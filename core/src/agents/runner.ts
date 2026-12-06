import { spawn } from 'node:child_process';
import { channelEnvironment } from './channel-env.ts';
import { StringDecoder } from 'node:string_decoder';
import { formatChatReadScope, invocationModel, parseOutput, redactSecrets, redactUnknown } from '@ensem/shared';
import type { Channel, ChannelChatIsolation } from '@ensem/shared';
import { InvocationClock, ProgressScanner } from './invocation-clock.ts';
import { BoundedTextBuffer, StreamRedactionBuffer } from './stream-buffer.ts';
import {
  killProcessTree,
  spawnWorkspaceProcess,
  waitForProcessGroupExit,
} from './workspace-process.ts';
import { agyAdapter } from './channels/agy.ts';
import { claudeAdapter } from './channels/claude.ts';
import { codexAdapter } from './channels/codex.ts';
import { dshAdapter } from './channels/dsh.ts';
import type {
  AgentRunner,
  BuiltInvocation,
  ChannelAdapter,
  ChannelCapabilities,
  InvocationActivity,
  InvocationLease,
  RunErrorKind,
  RunRequest,
  RunResult,
  Sandbox,
} from './types.ts';

export type {
  AgentRunner,
  BuiltInvocation,
  ChannelAdapter,
  ChannelCapabilities,
  InvocationActivity,
  InvocationLease,
  RunErrorKind,
  RunRequest,
  RunResult,
  Sandbox,
};

export function defaultAdapters(): Record<Channel, ChannelAdapter> {
  return {
    claude: claudeAdapter,
    codex: codexAdapter,
    agy: agyAdapter,
    dsh: dshAdapter,
  };
}

const MAX_ERROR_TEXT_CHARS = 32_768;
const ERROR_HEAD_CHARS = 10_240;
const ERROR_TAIL_CHARS = 20_480;
const MAX_STDOUT_CAPTURE_CHARS = 8 * 1024 * 1024;
const MAX_LINE_BUFFER_CHARS = MAX_STDOUT_CAPTURE_CHARS;
const STDOUT_HEAD_CHARS = 512 * 1024;
const STDOUT_TAIL_CHARS = 4 * 1024 * 1024;
const MAX_LEASE_DIAGNOSTIC_CHARS = 2048;
const PROGRESS_FLUSH_MS = 250;
const SHUTDOWN_GRACE_MS = 1_000;

type CompletedInvocation = RunResult<unknown> & { invocations: number };

function safeDiagnostic(text: string): string | undefined {
  const safe = redactSecrets(text.trim()).slice(0, MAX_LEASE_DIAGNOSTIC_CHARS);
  return safe || undefined;
}

function leaseOf(reservation: true | InvocationLease): InvocationLease | undefined {
  return typeof reservation === 'object' ? reservation : undefined;
}

function finishLease(lease: InvocationLease | undefined, outcome: RunErrorKind | 'succeeded', diagnostic?: string): void {
  if (!lease) return;
  if (diagnostic) lease.finish(outcome, diagnostic);
  else lease.finish(outcome);
}

function truncateDiagnosticText(text: string, maxChars: number = MAX_ERROR_TEXT_CHARS): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - ERROR_HEAD_CHARS - ERROR_TAIL_CHARS;
  return [
    text.slice(0, ERROR_HEAD_CHARS),
    `\n...[output truncated: omitted ${omitted} chars]...\n`,
    text.slice(text.length - ERROR_TAIL_CHARS),
  ].join('');
}

export function splitStreamLines(
  remainder: string,
  decoded: string,
  flushRest: boolean,
  maxLineChars: number,
): { complete: string; remainder: string } {
  const parts = (remainder + decoded).split('\n');
  let rest = flushRest ? '' : (parts.pop() ?? '');
  if (rest.length > maxLineChars) {
    // 没有换行的输出必须设上限，否则未终结行会无限增长；超过捕获上限的单行无法可靠解析，直接丢弃。
    rest = '';
  }
  return { complete: parts.join('\n'), remainder: rest };
}

function sanitizeRunResult<T>(res: RunResult<T>): RunResult<T> {
  const text = redactSecrets(res.text);
  return {
    ...res,
    text: res.ok ? text : truncateDiagnosticText(text),
    ...(res.json !== undefined ? { json: redactUnknown(res.json) } : {}),
  };
}

const SAFE_DEFAULT_CAPABILITIES: ChannelCapabilities = {
  write: false,
  resume: false,
  structuredOutput: 'prompt',
  usage: 'none',
  interrupt: 'process_group',
  chat: {
    sandbox: 'read-only-tools',
    readScope: 'unverified',
  },
};

export class SubprocessRunner implements AgentRunner {
  readonly #adapters: Record<Channel, ChannelAdapter>;

  constructor(overrides?: Partial<Record<Channel, ChannelAdapter>>) {
    this.#adapters = { ...defaultAdapters(), ...overrides };
  }

  capabilities(channel: Channel): ChannelCapabilities {
    return this.#adapters[channel]?.capabilities ?? SAFE_DEFAULT_CAPABILITIES;
  }

  canWrite(channel: Channel): boolean {
    return this.#adapters[channel]?.capabilities?.write === true;
  }

  chatIsolation(channel: Channel): ChannelChatIsolation {
    const chat = this.#adapters[channel]?.capabilities?.chat;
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
        error: 'failed',
        invocations: 0,
        durationMs: 0,
        exitCode: null,
        text: `Channel "${req.profile.channel}" does not enforce strict-no-tools across chat session paths.`,
      };
    }
    if (req.sandbox === 'workspace-write' && !this.canWrite(req.profile.channel)) {
      return {
        ok: false,
        error: 'failed',
        invocations: 0,
        durationMs: 0,
        exitCode: null,
        text: `Channel "${req.profile.channel}" is restricted to read-only roles until verified by sandbox probe.`,
      };
    }
    return sanitizeRunResult(await this.#runWithRetry(req, onChunk));
  }

  async #runWithRetry<T>(req: RunRequest<T>, onChunk?: (s: string) => void): Promise<RunResult<T>> {
    if (req.signal?.aborted) {
      return {
        ok: false,
        text: 'Invocation aborted before dispatch',
        durationMs: 0,
        exitCode: null,
        invocations: 0,
        error: 'aborted',
      };
    }
    const meta = invocationModel(req.profile);
    const firstReservation = req.reserveInvocation?.(meta) ?? true;
    if (!firstReservation) {
      return {
        ok: false,
        text: 'Project call budget exhausted before invocation',
        durationMs: 0,
        exitCode: null,
        invocations: 0,
        error: 'budget_exhausted',
      };
    }

    const adapter = this.#adapters[req.profile.channel];
    const supportsResume = adapter.capabilities?.resume === true;
    const effectiveFirstReq: RunRequest<unknown> =
      !supportsResume && req.resumeSessionId !== undefined
        ? (() => {
            const { resumeSessionId: _dropped, ...withoutResume } = req as RunRequest<unknown>;
            return withoutResume;
          })()
        : (req as RunRequest<unknown>);
    const firstLease = leaseOf(firstReservation);
    const first = await this.#runLeased(adapter, effectiveFirstReq, onChunk, firstLease);
    if (!first.ok || !req.schema) {
      finishLease(firstLease, first.error ?? 'succeeded', first.diagnostic);
      return first as RunResult<T>;
    }

    const firstCandidate = first.json !== undefined ? first.json : first.text;
    const checked1 = parseOutput(req.schema, firstCandidate);
    if (checked1.ok) {
      firstLease?.finish('succeeded');
      return { ...first, json: checked1.data };
    }
    const firstSchemaDiag =
      safeDiagnostic(`Schema validation failed: ${checked1.error}`) ??
      'Output failed schema validation';
    firstLease?.finish('schema_invalid', firstSchemaDiag);
    if (req.signal?.aborted) {
      return {
        ok: false,
        text: redactSecrets(first.text || 'Invocation aborted'),
        exitCode: first.exitCode,
        durationMs: first.durationMs,
        invocations: first.invocations,
        error: 'aborted',
        ...(first.sessionId !== undefined ? { sessionId: first.sessionId } : {}),
        ...(first.costUsd !== undefined ? { costUsd: first.costUsd } : {}),
      };
    }

    // 格式修复重试也必须通过同一个额度预留入口，严禁在预算耗尽后偷偷启动第二次子进程。
    const secondReservation = req.reserveInvocation?.(meta) ?? true;
    if (!secondReservation) {
      return {
        ok: false,
        text: redactSecrets(first.text),
        exitCode: first.exitCode,
        durationMs: first.durationMs,
        invocations: first.invocations,
        error: 'schema_invalid',
        diagnostic: firstSchemaDiag,
        ...(first.sessionId !== undefined ? { sessionId: first.sessionId } : {}),
        ...(first.costUsd !== undefined ? { costUsd: first.costUsd } : {}),
      };
    }

    // 结构化输出校验失败：有会话 ID 时仅发精简修复指令（不重发长 prompt），且强制降级写权限防二次改盘。
    const retrySessionId = supportsResume ? (first.sessionId ?? req.resumeSessionId) : undefined;
    const repairInstruction = `Schema validation failed: ${checked1.error}. Without running any tools or modifying files, respond ONLY with a valid JSON object conforming to the required schema.`;
    const retryPrompt =
      retrySessionId !== undefined
        ? repairInstruction
        : [
            req.prompt,
            '',
            `Previous output to repair:\n${redactSecrets(first.text)}`,
            '',
            repairInstruction,
          ].join('\n');
    const downgradedSandbox: Sandbox = req.sandbox === 'workspace-write' ? 'read-only' : req.sandbox;

    const { resumeSessionId: _prevResume, ...baseRetryReq } = req as RunRequest<unknown>;
    const retryReq: RunRequest<unknown> = {
      ...baseRetryReq,
      prompt: retryPrompt,
      sandbox: downgradedSandbox,
      ...(retrySessionId !== undefined ? { resumeSessionId: retrySessionId } : {}),
    };

    const secondLease = leaseOf(secondReservation);
    const second = await this.#runLeased(adapter, retryReq, onChunk, secondLease);
    const totalDuration = first.durationMs + second.durationMs;
    const invocations = first.invocations + second.invocations;
    const totalCost =
      first.costUsd !== undefined || second.costUsd !== undefined
        ? (first.costUsd ?? 0) + (second.costUsd ?? 0)
        : undefined;

    if (!second.ok) {
      finishLease(secondLease, second.error ?? 'failed', second.diagnostic);
      return {
        ...(second as RunResult<T>),
        durationMs: totalDuration,
        invocations,
        ...(second.invocations === 0 && first.sessionId !== undefined ? { sessionId: first.sessionId } : {}),
        ...(totalCost !== undefined ? { costUsd: totalCost } : {}),
      };
    }

    const secondCandidate = second.json !== undefined ? second.json : second.text;
    const checked2 = parseOutput(req.schema, secondCandidate);
    if (checked2.ok) {
      secondLease?.finish('succeeded');
      return {
        ...second,
        ok: true,
        json: checked2.data,
        durationMs: totalDuration,
        invocations,
        ...(totalCost !== undefined ? { costUsd: totalCost } : {}),
      };
    }

    const secondSchemaDiag =
      safeDiagnostic(`Schema validation failed: ${checked2.error}`) ??
      'Output failed schema validation';
    secondLease?.finish('schema_invalid', secondSchemaDiag);
    return {
      ok: false,
      text: redactSecrets(second.text),
      exitCode: second.exitCode,
      durationMs: totalDuration,
      invocations,
      error: 'schema_invalid',
      diagnostic: secondSchemaDiag,
      ...(second.sessionId !== undefined ? { sessionId: second.sessionId } : {}),
      ...(totalCost !== undefined ? { costUsd: totalCost } : {}),
    };
  }

  /** 运行一次子进程；若运行器自身抛错，也要把预约的调用记为失败，避免账本里留下悬空的 running。 */
  async #runLeased(
    adapter: ChannelAdapter,
    req: RunRequest<unknown>,
    onChunk: ((s: string) => void) | undefined,
    lease: InvocationLease | undefined,
  ): Promise<CompletedInvocation> {
    try {
      return await this.#runOnce(adapter, req, onChunk, lease);
    } catch (error) {
      lease?.finish('failed');
      throw error;
    }
  }

  #runOnce(
    adapter: ChannelAdapter,
    req: RunRequest<unknown>,
    onChunk?: (s: string) => void,
    lease?: InvocationLease,
  ): Promise<CompletedInvocation> {
    const started = Date.now();
    const startedMonotonic = performance.now();
    const built = adapter.build(req);
    const canceledBeforeLaunch = (): CompletedInvocation => {
      lease?.releaseUnstarted?.();
      return {
        ok: false,
        text: 'Invocation aborted',
        durationMs: 0,
        exitCode: null,
        invocations: 0,
        error: 'aborted',
      };
    };

    return new Promise<CompletedInvocation>((resolve, reject) => {
      if (req.signal?.aborted) {
        resolve(canceledBeforeLaunch());
        return;
      }
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      const stdoutBuf = new BoundedTextBuffer({
        maxChars: MAX_STDOUT_CAPTURE_CHARS,
        headChars: STDOUT_HEAD_CHARS,
        tailChars: STDOUT_TAIL_CHARS,
        label: 'stdout',
      });
      const stderrBuf = new BoundedTextBuffer({
        maxChars: MAX_ERROR_TEXT_CHARS,
        headChars: ERROR_HEAD_CHARS,
        tailChars: ERROR_TAIL_CHARS,
        label: 'output',
      });
      let lineRemainder = '';
      const policy = lease?.renewalPolicy ?? req.renewalPolicy;
      const clock = new InvocationClock({
        fixedMs: req.timeoutMs,
        renewable: adapter.extractProgressKeys !== undefined,
        wallStart: started,
        monotonicStart: startedMonotonic,
        ...(policy ? { policy } : {}),
      });
      clock.activity.firstOutputAt = null;
      const progressScanner = adapter.extractProgressKeys
        ? new ProgressScanner((line) => adapter.extractProgressKeys!(line))
        : undefined;
      const streamRedactor = onChunk ? new StreamRedactionBuffer(onChunk) : undefined;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let launched = false;
      let launchFailure: { error: unknown } | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      let progressDirty = false;
      let onSignalAbort: (() => void) | undefined;

      const publishProgress = () => {
        if (progressTimer) clearTimeout(progressTimer);
        progressTimer = undefined;
        progressDirty = false;
        lease?.progress({ ...clock.activity });
      };

      const finish = (res: RunResult<unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(mainTimer);
        if (killTimer) clearTimeout(killTimer);
        if (onSignalAbort && req.signal) {
          req.signal.removeEventListener('abort', onSignalAbort);
        }
        try {
          const failure = launchFailure ?? supervised?.launchFailure();
          if (failure) throw failure.error;
          if (supervised?.launchUnconfirmed()) {
            resolve({
              ok: false, invocations: 0, exitCode: null, durationMs: res.durationMs, error: 'failed',
              launchUnconfirmed: true,
              text: 'CLI launch could not be confirmed. Inspect the worktree before retrying.',
            });
            return;
          }
          if (!launched) lease?.releaseUnstarted?.();
          else publishProgress();
          resolve({ ...res, invocations: launched ? 1 : 0 });
        } catch (error) {
          reject(error);
        }
      };

      publishProgress();
      if (req.signal?.aborted) {
        resolve(canceledBeforeLaunch());
        return;
      }
      const env = channelEnvironment(req.profile.channel, process.env, built.env);
      const confirmLaunch = () => {
        launched = true;
        lease?.confirmLaunch?.();
        publishProgress();
      };
      const supervised = req.registerWorkspaceProcess
        ? spawnWorkspaceProcess(built.cmd, built.args, req.cwd, env, req.registerWorkspaceProcess, {
          canStart: () => !req.signal?.aborted && !aborted && !timedOut && !settled,
          ...(lease?.beginLaunch ? { begin: lease.beginLaunch } : {}),
          confirm: confirmLaunch,
        })
        : undefined;
      let child = supervised?.child;
      if (!child) {
        lease?.beginLaunch?.();
        if (req.signal?.aborted) {
          resolve(canceledBeforeLaunch());
          return;
        }
        try {
          child = spawn(built.cmd, built.args, {
            cwd: req.cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          });
        } catch (error) {
          lease?.releaseUnstarted?.();
          throw error;
        }
      }
      const subprocess = child;
      const childPgid = child.pid;

      const terminateChildTree = () => {
        killProcessTree(childPgid, 'SIGTERM');
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killProcessTree(childPgid, 'SIGKILL');
            subprocess.stdout.destroy();
            subprocess.stderr.destroy();
          }, SHUTDOWN_GRACE_MS);
          killTimer.unref();
        }
      };

      if (!supervised) child.once('spawn', () => {
        try {
          confirmLaunch();
        } catch (error) {
          launchFailure = { error };
          terminateChildTree();
        }
      });

      let mainTimer: ReturnType<typeof setTimeout>;
      const checkDeadline = () => {
        const decision = aborted ? { action: 'expired' as const } : clock.onDeadline(performance.now(), Date.now());
        if (decision.action === 'renewed') {
          publishProgress();
          mainTimer = setTimeout(checkDeadline, decision.delayMs);
          return;
        }
        timedOut = true;
        terminateChildTree();
      };
      mainTimer = setTimeout(checkDeadline, clock.delayMs(performance.now()));

      if (req.signal) {
        onSignalAbort = () => {
          aborted = true;
          clearTimeout(mainTimer);
          terminateChildTree();
        };
        if (req.signal.aborted) {
          onSignalAbort();
        } else {
          req.signal.addEventListener('abort', onSignalAbort, { once: true });
        }
      }

      const flushCompleteLines = (decoded: string, flushRest: boolean) => {
        if (!streamRedactor) return;
        if (!adapter.extractStreamChunk) {
          streamRedactor.push(decoded, flushRest);
          return;
        }
        const { complete, remainder } = splitStreamLines(
          lineRemainder,
          decoded,
          flushRest,
          MAX_LINE_BUFFER_CHARS,
        );
        lineRemainder = remainder;
        streamRedactor.push(adapter.extractStreamChunk(complete), flushRest);
      };

      const recordFirstOutput = (buf: Buffer) => {
        if (!buf.length || clock.activity.firstOutputAt !== null || aborted || timedOut || settled) return false;
        clock.activity.firstOutputAt = Date.now();
        return true;
      };
      child.stdout.on('data', (buf: Buffer) => {
        const firstOutput = recordFirstOutput(buf);
        const piece = stdoutDecoder.write(buf);
        stdoutBuf.append(piece);
        if (progressScanner && !aborted && !timedOut && progressScanner.scan(piece) > 0) {
          const first = clock.recordProgress(performance.now(), Date.now());
          progressDirty = true;
          if (first || firstOutput) publishProgress();
          else if (lease && !progressTimer) progressTimer = setTimeout(() => {
            if (progressDirty && !settled) publishProgress();
          }, PROGRESS_FLUSH_MS);
        } else if (firstOutput) publishProgress();
        flushCompleteLines(piece, false);
      });

      child.stderr.on('data', (buf: Buffer) => {
        stderrBuf.append(stderrDecoder.write(buf));
        if (recordFirstOutput(buf)) publishProgress();
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        const durationMs = Date.now() - started;
        if (aborted) {
          finish({ ok: false, text: 'Invocation aborted', durationMs, exitCode: null, error: 'aborted' });
          return;
        }
        if (err.code === 'ENOENT') {
          finish({
            ok: false,
            text: err.message,
            durationMs,
            exitCode: null,
            error: 'not_installed',
            diagnostic: 'CLI executable not found',
          });
          return;
        }
        finish({
          ok: false,
          text: redactSecrets(err.message),
          durationMs,
          exitCode: null,
          error: 'failed',
          diagnostic: 'Failed to start CLI process',
        });
      });

      child.on('close', (wrapperCode) => {
        if (settled) return;
        clearTimeout(mainTimer);
        const report = supervised?.exit();
        const code = report ? report.code : wrapperCode;
        const tailOut = stdoutDecoder.end();
        const tailErr = stderrDecoder.end();
        if (tailOut) stdoutBuf.append(tailOut);
        if (tailErr) stderrBuf.append(tailErr);
        flushCompleteLines(tailOut, true);

        const stdout = stdoutBuf.toString();
        const stderr = stderrBuf.toString();
        const diagnostic = safeDiagnostic(stderr);

        const durationMs = Date.now() - started;
        const confirmExit = async () => {
          if (await waitForProcessGroupExit(childPgid)) return true;
          killProcessTree(childPgid, 'SIGTERM');
          if (await waitForProcessGroupExit(childPgid, SHUTDOWN_GRACE_MS)) return true;
          killProcessTree(childPgid, 'SIGKILL');
          return waitForProcessGroupExit(childPgid, 1000);
        };
        if (aborted) {
          void confirmExit().then((exited) => {
            finish({
              ok: false,
              text: exited ? redactSecrets(stderr || stdout || 'Invocation aborted') : 'Failed to confirm process group exit after abort',
              durationMs,
              exitCode: code,
              error: exited ? 'aborted' : 'failed',
              ...(exited ? (diagnostic ? { diagnostic } : {}) : { diagnostic: 'Failed to confirm process group exit after abort' }),
            });
          });
          return;
        }
        if (timedOut) {
          void confirmExit().then((exited) => {
            finish({
              ok: false,
              text: exited ? redactSecrets(stderr || stdout) : 'Failed to confirm process group exit after timeout',
              durationMs,
              exitCode: code,
              error: exited ? 'timeout' : 'failed',
              ...(exited ? (diagnostic ? { diagnostic } : {}) : { diagnostic: 'Failed to confirm process group exit after timeout' }),
            });
          });
          return;
        }

        const complete = () => {
          if (report?.error) {
            finish({ ok: false, text: report.error, durationMs, exitCode: null,
              error: report.error === 'ENOENT' ? 'not_installed' : 'failed', diagnostic: 'Failed to start CLI process' });
            return;
          }
          const partial = adapter.parse(stdout, stderr, code);
          const error = partial.error ?? (code !== 0 ? 'failed' : undefined);
          const ok = error === undefined;
          const rawText = partial.text ?? (ok ? stdout : stderr || stdout);
          const fallbackDiagnostic =
            !ok && !partial.diagnostic && !stderr.trim() && !rawText.trim()
              ? code !== null
                ? `CLI exited with code ${code}`
                : `CLI failed (${error})`
              : undefined;
          const effectiveDiagnostic = !ok
            ? safeDiagnostic(partial.diagnostic || stderr || rawText || fallbackDiagnostic || '')
            : undefined;
          const finalText = ok
            ? rawText
            : redactSecrets(rawText.trim() ? rawText : effectiveDiagnostic ?? fallbackDiagnostic ?? error);
          finish({
            ok,
            text: finalText,
            durationMs,
            exitCode: code,
            ...(partial.json !== undefined ? { json: partial.json } : {}),
            ...(partial.sessionId !== undefined ? { sessionId: partial.sessionId } : {}),
            ...(partial.costUsd !== undefined ? { costUsd: partial.costUsd } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(effectiveDiagnostic ? { diagnostic: effectiveDiagnostic } : {}),
            ...(partial.retryAfterMs !== undefined ? { retryAfterMs: partial.retryAfterMs } : {}),
            ...(partial.resetAt !== undefined ? { resetAt: partial.resetAt } : {}),
          });
        };
        void confirmExit().then((exited) => {
          if (exited) complete();
          else finish({ ok: false, text: 'Failed to confirm process group exit', diagnostic: 'Failed to confirm process group exit', durationMs, exitCode: code, error: 'failed' });
        });
      });

      child.stdin.on('error', () => {});
      if (built.stdin !== undefined) {
        child.stdin.end(built.stdin);
      } else {
        child.stdin.end();
      }
    }).finally(() => built.cleanup?.());
  }
}
