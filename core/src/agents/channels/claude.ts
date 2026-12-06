import { existsSync } from 'node:fs';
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
  /not logged in|please run \/login|authentication required|\b401\s+unauthorized\b/i;
const RATE_LIMIT_RE =
  /rate[_\s-]?limit|\b429\b.*(?:too many|rate|limit)|overloaded|quota exceeded|too many requests/i;

function classifyError(errorSource: string, status?: unknown, resetAtHint?: number) {
  return classifyCliErrorWithTiming(errorSource, {
    notLoggedInRe: NOT_LOGGED_IN_RE,
    rateLimitRe: RATE_LIMIT_RE,
    statusCode: status,
    ...(resetAtHint !== undefined ? { resetAtHint } : {}),
  });
}

// `type` 缺失不等于“这是一个 result 事件”。只有带 result 信封字段的无 type 事件才按结果解析，
// 否则任何一行无 type 的 JSON 日志都会冒充结果并吞掉纯文本回退。
function isResultEnvelope(ev: Record<string, unknown>): boolean {
  if (ev.type === 'result') return true;
  if (ev.type !== undefined) return false;
  return (
    'result' in ev ||
    'structured_output' in ev ||
    'is_error' in ev ||
    'total_cost_usd' in ev ||
    'api_error_status' in ev
  );
}

export const CLAUDE_HEADLESS_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SESSION_ATTENDED: '0',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
};
export const CLAUDE_HEADLESS_SETTINGS = {
  disableAllHooks: true,
  autoMemoryEnabled: false,
  env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
};
export const CLAUDE_MANAGED_MCP_PATH = '/Library/Application Support/ClaudeCode/managed-mcp.json';

export function claudeStrictMcpFlags(managedMcpPath: string = CLAUDE_MANAGED_MCP_PATH): string[] {
  return existsSync(managedMcpPath) ? [] : ['--strict-mcp-config'];
}

export const CLAUDE_NO_TOOLS_FLAGS = [
  // Some account configurations supply authentication through user settings.
  '--tools', '', '--setting-sources', 'user', '--disable-slash-commands', '--no-chrome',
];

export function createClaudeAdapter(opts?: { managedMcpPath?: string }): ChannelAdapter {
  return {
    capabilities: {
      write: true,
      resume: true,
      structuredOutput: 'native',
      usage: 'cost_usd',
      interrupt: 'process_group',
      chat: {
        sandbox: 'strict-no-tools',
        readScope: 'no-tool-reads',
      },
    },

    build(req: RunRequest<unknown>): BuiltInvocation {
      const args: string[] = [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--permission-prompts',
        'none',
        ...claudeStrictMcpFlags(opts?.managedMcpPath),
        '--model',
        req.profile.model,
      ];

    if (req.profile.reasoningEffort) {
      args.push('--effort', req.profile.reasoningEffort);
    }

    if (req.sandbox === 'none') {
      args.push(
        '--settings',
        JSON.stringify(CLAUDE_HEADLESS_SETTINGS),
        ...CLAUDE_NO_TOOLS_FLAGS,
        ...(req.persistSession ? [] : ['--no-session-persistence']),
      );
    } else if (req.sandbox === 'read-only') {
      args.push(
        '--settings',
        JSON.stringify(CLAUDE_HEADLESS_SETTINGS),
        '--tools',
        'Read,Glob,Grep',
      );
    } else {
      args.push(
        '--permission-mode',
        'acceptEdits',
        '--settings',
        JSON.stringify({
          ...CLAUDE_HEADLESS_SETTINGS,
          sandbox: {
            enabled: true,
            autoAllowBashIfSandboxed: true,
            allowUnsandboxedCommands: false,
          },
        }),
      );
    }

    if (req.resumeSessionId) {
      args.push('--resume', req.resumeSessionId);
    }
    if (req.schema) {
      args.push('--json-schema', JSON.stringify(toStrictJsonSchema(req.schema)));
    }

    return {
      cmd: 'claude',
      args,
      stdin: req.prompt,
      env: { ...CLAUDE_HEADLESS_ENV },
    };
  },

  extractStreamChunk(rawChunk: string): string {
    const pieces: string[] = [];
    forEachJsonLine(rawChunk, (ev) => {
      if (ev.type !== 'stream_event') return;
      const inner = ev.event as Record<string, unknown> | undefined;
      if (inner?.type !== 'content_block_delta') return;
      const delta = inner.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        pieces.push(delta.text);
      }
    });
    return pieces.join('');
  },

  extractProgressKeys(rawChunk: string): string[] {
    const keys: string[] = [];
    forEachJsonLine(rawChunk, (ev) => {
      if (ev.type === 'stream_event') {
        const inner = ev.event as Record<string, unknown> | undefined;
        if (inner?.type === 'content_block_delta') {
          const delta = inner.delta as Record<string, unknown> | undefined;
          const text =
            typeof delta?.text === 'string'
              ? delta.text
              : typeof delta?.thinking === 'string'
                ? delta.thinking
                : typeof delta?.partial_json === 'string'
                  ? delta.partial_json
                  : '';
          if (text.trim()) {
            keys.push(JSON.stringify(['delta', inner.index, delta?.type, text]));
          }
        } else if (inner?.type === 'content_block_start') {
          const block = inner.content_block as Record<string, unknown> | undefined;
          if (block?.type === 'tool_use' && typeof block.id === 'string') {
            keys.push(JSON.stringify(['tool_start', block.id, block.name]));
          }
        }
        return;
      }

      if (ev.type === 'assistant') {
        const msg = ev.message as Record<string, unknown> | undefined;
        const msgId = typeof msg?.id === 'string' ? msg.id : undefined;
        const content = Array.isArray(msg?.content) ? msg.content : [];
        for (const item of content) {
          const block = item as Record<string, unknown> | undefined;
          if (block?.type === 'tool_use' && typeof block.id === 'string') {
            keys.push(JSON.stringify(['assistant_tool', block.id, block.name]));
          } else if (block?.type === 'text' && msgId && typeof block.text === 'string' && block.text.trim()) {
            keys.push(JSON.stringify(['assistant_text', msgId, block.text]));
          }
        }
        return;
      }

      if (ev.type === 'user') {
        const msg = ev.message as Record<string, unknown> | undefined;
        const content = Array.isArray(msg?.content) ? msg.content : [];
        for (const item of content) {
          const block = item as Record<string, unknown> | undefined;
          if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            keys.push(JSON.stringify(['tool_result', block.tool_use_id, block.is_error]));
          }
        }
      }
    });
    return keys;
  },

  parse(stdout: string, stderr: string, exitCode: number | null): Partial<RunResult<unknown>> {
    let sessionId: string | undefined;
    let costUsd: number | undefined;
    let structured: unknown;
    let resultText: string | undefined;
    let lastAssistantText = '';
    let isError = false;
    let apiErrorStatus: unknown;
    let resetAtHint: number | undefined;
    let sawJsonEnvelope = false;

    forEachJsonLine(stdout, (ev) => {
      resetAtHint ??= extractStructuredResetHint(ev);
      if (typeof ev.session_id === 'string') {
        sessionId = ev.session_id;
      }
      if (ev.type === 'assistant') {
        sawJsonEnvelope = true;
        const msg = ev.message as Record<string, unknown> | undefined;
        const content = Array.isArray(msg?.content) ? msg.content : [];
        const texts = content
          .map((item) => {
            const b = item as Record<string, unknown> | undefined;
            return b?.type === 'text' && typeof b.text === 'string' ? b.text : '';
          })
          .filter(Boolean);
        if (texts.length > 0) {
          lastAssistantText = texts.join('');
        }
        return;
      }
      if (isResultEnvelope(ev)) {
        sawJsonEnvelope = true;
        if (typeof ev.total_cost_usd === 'number') {
          costUsd = ev.total_cost_usd;
        }
        if (ev.is_error === true) {
          isError = true;
        }
        if (ev.api_error_status !== undefined) {
          apiErrorStatus = ev.api_error_status;
        }
        if (ev.structured_output !== undefined) {
          structured = ev.structured_output;
        }
        if (typeof ev.result === 'string') {
          resultText = ev.result;
        } else if (ev.structured_output !== undefined && resultText === undefined) {
          resultText = JSON.stringify(ev.structured_output);
        }
      }
    });

    if (sawJsonEnvelope) {
      const finalBody = resultText ?? lastAssistantText;
      if (isError || exitCode !== 0) {
        const diagnosticParts = isError ? [finalBody, stderr] : [stderr];
        const classified = classifyError(joinNonEmpty(diagnosticParts), apiErrorStatus, resetAtHint);
        return buildCliFailure({
          diagnosticParts,
          bodyParts: isError ? [] : [finalBody],
          ...classified,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
        });
      }
      return {
        text: finalBody,
        ...(structured !== undefined ? { json: structured } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      };
    }

    if (exitCode !== 0) {
      const shortStdout = stdout.trim().length <= 160 ? stdout : undefined;
      const diagnosticParts = shortStdout !== undefined ? [shortStdout, stderr] : [stderr];
      const classified = classifyError(joinNonEmpty(diagnosticParts), undefined, resetAtHint);
      return buildCliFailure({
        diagnosticParts,
        bodyParts: shortStdout !== undefined ? [] : [stdout],
        ...classified,
      });
    }
    return { text: stdout };
  },
  };
}

export const claudeAdapter: ChannelAdapter = createClaudeAdapter();
