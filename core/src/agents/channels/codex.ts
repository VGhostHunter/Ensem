import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toStrictJsonSchema } from '@ensem/shared';
import type { BuiltInvocation, ChannelAdapter, RunRequest, RunResult } from '../types.ts';
import {
  buildCliFailure,
  classifyCliErrorWithTiming,
  extractStructuredResetHint,
  forEachJsonLine,
  joinNonEmpty,
} from './shared.ts';

const NOT_LOGGED_IN_RE =
  /\b401\s+unauthorized\b|missing bearer or basic authentication|not logged in/i;
const RATE_LIMIT_RE =
  /rate[_\s-]?limit|\b429\b.*(?:too many|rate|limit|usage)|usage limit|quota exceeded/i;

function classifyError(diagnostic: string, resetAtHint?: number) {
  return classifyCliErrorWithTiming(diagnostic, {
    notLoggedInRe: NOT_LOGGED_IN_RE,
    rateLimitRe: RATE_LIMIT_RE,
    ...(resetAtHint !== undefined ? { resetAtHint } : {}),
  });
}

const CODEX_MEMORY_FLAGS = [
  '-c', 'features.memories=false',
  '-c', 'memories.generate_memories=false',
  '-c', 'memories.use_memories=false',
];

export const codexAdapter: ChannelAdapter = {
  capabilities: {
    write: true,
    resume: true,
    structuredOutput: 'native',
    usage: 'tokens_only',
    interrupt: 'process_group',
    chat: {
      sandbox: 'read-only-tools',
      readScope: 'broader',
    },
  },

  build(req: RunRequest<unknown>): BuiltInvocation {
    const sandboxMode = req.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only';
    const effortArgs = req.profile.reasoningEffort
      ? ['-c', 'model_reasoning_effort=' + JSON.stringify(req.profile.reasoningEffort)] : [];
    let schemaFile: string | undefined;
    if (req.schema) {
      schemaFile = join(tmpdir(), `ensem-codex-schema-${randomUUID()}.json`);
      writeFileSync(schemaFile, JSON.stringify(toStrictJsonSchema(req.schema)));
    }
    const cleanup = schemaFile
      ? () => {
          rmSync(schemaFile, { force: true });
        }
      : undefined;

    if (req.resumeSessionId) {
      // codex exec resume 子命令不接受 -s 与 -C，改由 -c 覆盖沙箱并屏蔽外部全局 MCP，cwd 由 spawn 传入。
      const args: string[] = [
        'exec',
        'resume',
        '--json',
        '-c',
        'approval_policy="never"',
        '-c',
        'mcp_servers={}',
        ...CODEX_MEMORY_FLAGS,
        ...effortArgs,
        '-c',
        `sandbox_mode="${sandboxMode}"`,
        '-m',
        req.profile.model,
      ];
      if (req.sandbox === 'none') {
        args.push('--skip-git-repo-check');
        if (!req.persistSession) {
          args.push('--ephemeral');
        }
      }
      if (schemaFile) {
        args.push('--output-schema', schemaFile);
      }
      args.push(req.resumeSessionId, '-');
      return { cmd: 'codex', args, stdin: req.prompt, ...(cleanup ? { cleanup } : {}) };
    }

    const args: string[] = [
      'exec',
      '--json',
      '-c',
      'approval_policy="never"',
      '-c',
      'mcp_servers={}',
      ...CODEX_MEMORY_FLAGS,
      ...effortArgs,
      '-s',
      sandboxMode,
      '-m',
      req.profile.model,
      '-C',
      req.cwd,
    ];
    if (req.sandbox === 'none') {
      args.push('--skip-git-repo-check');
      if (!req.persistSession) {
        args.push('--ephemeral');
      }
    }
    if (schemaFile) {
      args.push('--output-schema', schemaFile);
    }
    args.push('-');

    return { cmd: 'codex', args, stdin: req.prompt, ...(cleanup ? { cleanup } : {}) };
  },

  extractStreamChunk(rawChunk: string): string {
    const texts: string[] = [];
    forEachJsonLine(rawChunk, (ev) => {
      const item = ev.item as Record<string, unknown> | undefined;
      if (ev.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') {
        texts.push(item.text);
      }
    });
    return texts.join('');
  },

  extractProgressKeys(rawChunk: string): string[] {
    const keys: string[] = [];
    forEachJsonLine(rawChunk, (event) => {
      if (event.type !== 'item.started' && event.type !== 'item.completed') return;
      const item = event.item as Record<string, unknown> | undefined;
      if (typeof item?.id !== 'string' || !item.id.trim()) return;
      keys.push(JSON.stringify([event.type, item.id, item.type, item.status]));
    });
    return keys;
  },

  parse(stdout: string, stderr: string, exitCode: number | null): Partial<RunResult<unknown>> {
    let sessionId: string | undefined;
    let lastMessage = '';
    const cliErrors: string[] = [];
    let sawTurnCompleted = false;
    let sawTurnFailed = false;
    let sawErrorEvent = false;
    let resetAtHint: number | undefined;
    let sawJsonEnvelope = false;

    forEachJsonLine(stdout, (ev) => {
      sawJsonEnvelope = true;
      resetAtHint ??= extractStructuredResetHint(ev);
      if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
        sessionId = ev.thread_id;
      }
      if (ev.type === 'turn.completed') {
        sawTurnCompleted = true;
      }
      if (ev.type === 'error') {
        sawErrorEvent = true;
        if (typeof ev.message === 'string') cliErrors.push(ev.message);
        const nestedErr = ev.error as Record<string, unknown> | undefined;
        resetAtHint ??= extractStructuredResetHint(nestedErr);
      }
      if (ev.type === 'turn.failed') {
        sawTurnFailed = true;
        const errObj = ev.error as Record<string, unknown> | undefined;
        resetAtHint ??= extractStructuredResetHint(errObj);
        if (typeof errObj?.message === 'string') cliErrors.push(errObj.message);
      }
      const item = ev.item as Record<string, unknown> | undefined;
      if (ev.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') {
        lastMessage = item.text;
      }
    });

    // codex 可能以退出码 0 结束一次被中断的流式回合（例如上游 429 后只写出 error/turn.failed 事件），
    // 因此成功与否以事件流为准：显式失败事件一律失败，error 事件只有在随后正常完成回合时才可忽略。
    const failed = exitCode !== 0 || sawTurnFailed || (sawErrorEvent && !sawTurnCompleted);
    if (failed) {
      // 严禁把模型回复正文 lastMessage 送入 classifyError，防止业务代码含 401/429/quota 误杀下线。
      const diagnosticParts = [...cliErrors, stderr];
      const classified = classifyError(joinNonEmpty(diagnosticParts), resetAtHint);
      return buildCliFailure({
        diagnosticParts,
        bodyParts: [lastMessage],
        ...classified,
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    }

    return {
      text: sawJsonEnvelope ? lastMessage : stdout.trim(),
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  },
};
