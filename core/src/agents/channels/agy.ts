import { stripAgyEffortSuffix, toStrictJsonSchema } from '@ensem/shared';
import type { BuiltInvocation, ChannelAdapter, RunRequest, RunResult } from '../types.ts';
import {
  buildCliFailure,
  classifyCliErrorWithTiming,
  extractStructuredResetHint,
  forEachJsonLine,
  joinNonEmpty,
  stableFields,
} from './shared.ts';

const NOT_LOGGED_IN_RE =
  /authentication required|authentication failed or timed out|please visit the url to log in/i;
const RATE_LIMIT_RE =
  /resource_exhausted|\b429\b.*(?:too many|rate|limit|quota)|third-party quota reached|quota exceeded|rate[_\s-]?limit/i;

function classifyError(diagnostic: string, resetAtHint?: number) {
  return classifyCliErrorWithTiming(diagnostic, {
    notLoggedInRe: NOT_LOGGED_IN_RE,
    rateLimitRe: RATE_LIMIT_RE,
    ...(resetAtHint !== undefined ? { resetAtHint } : {}),
  });
}

export const AGY_HEADLESS_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
};

export const agyAdapter: ChannelAdapter = {
  capabilities: {
    write: true,
    resume: true,
    structuredOutput: 'native',
    usage: 'tokens_only',
    interrupt: 'process_group',
    chat: {
      sandbox: 'strict-no-tools',
      readScope: 'no-tool-reads',
    },
  },

  build(req: RunRequest<unknown>): BuiltInvocation {
    // 严禁传 --dangerously-skip-permissions（实测会放开全局文件系统与 git push）；
    // 配有 reasoningEffort 时自动剥离后缀传家族基名，防止触发 "--model ...-medium conflicts with --effort=high"。
    const effectiveModel = req.profile.reasoningEffort
      ? stripAgyEffortSuffix(req.profile.model)
      : req.profile.model;
    const args: string[] = [
      '--model',
      effectiveModel,
      ...(req.profile.reasoningEffort ? ['--effort', req.profile.reasoningEffort] : []),
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--sandbox',
    ];

    if (req.sandbox === 'none') {
      args.push(
        '--settings',
        JSON.stringify({
          permissions: {
            deny: ['write_file(*)', 'read_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
          },
        }),
      );
    } else if (req.sandbox === 'read-only') {
      args.push(
        '--settings',
        JSON.stringify({
          permissions: {
            deny: ['write_file(*)', 'command(*)', 'execute_url(*)', 'mcp(*)'],
          },
        }),
      );
    } else {
      args.push(
        '--mode',
        'accept-edits',
        '--settings',
        JSON.stringify({ toolPermission: 'proceed-in-sandbox' }),
      );
    }

    if (req.resumeSessionId) {
      args.push('--conversation', req.resumeSessionId);
    }
    if (req.schema) {
      args.push('--json-schema', JSON.stringify(toStrictJsonSchema(req.schema)));
    }
    args.push('-p=');

    const stdin = `${JSON.stringify({ event: 'user', message: { role: 'user', content: req.prompt } })}\n`;
    return {
      cmd: 'agy',
      args,
      stdin,
      env: { ...AGY_HEADLESS_ENV },
    };
  },

  extractStreamChunk(rawChunk: string): string {
    const pieces: string[] = [];
    forEachJsonLine(rawChunk, (ev) => {
      const step = ev.step_update as Record<string, unknown> | undefined;
      if (ev.event === 'step_update' && typeof step?.text_delta === 'string') {
        pieces.push(step.text_delta);
      }
    });
    return pieces.join('');
  },

  extractProgressKeys(rawChunk: string): string[] {
    const keys: string[] = [];
    forEachJsonLine(rawChunk, (event) => {
      if (event.event !== 'step_update') return;
      const step = event.step_update as Record<string, unknown> | undefined;
      if (typeof step?.text_delta === 'string' && step.text_delta.trim()) {
        keys.push(JSON.stringify(['text', step.text_delta]));
      }
      const identity = stableFields(step, ['tool_call_id', 'toolCallId']);
      if (Object.keys(identity).length && (typeof step?.status === 'string' || typeof step?.tool_name === 'string')) {
        keys.push(JSON.stringify(['tool', identity, step?.status, step?.tool_name]));
      }
      for (const field of ['tool_call', 'tool_use', 'tool_result']) {
        const tool = step?.[field] as Record<string, unknown> | undefined;
        const identity = stableFields(tool, ['id', 'tool_call_id', 'toolCallId', 'step_id', 'stepId']);
        if (Object.keys(identity).length) keys.push(JSON.stringify([field, identity, tool?.status]));
      }
    });
    return keys;
  },

  parse(stdout: string, stderr: string, exitCode: number | null): Partial<RunResult<unknown>> {
    let sessionId: string | undefined;
    let responseText = '';
    let structured: unknown;
    let status: string | undefined;
    let reportedError = false;
    let errorMessage = '';
    let resetAtHint: number | undefined;
    let deniedActions: unknown[] = [];

    forEachJsonLine(stdout, (ev) => {
      if (ev.event !== 'result' && (ev.event !== undefined || (ev.status === undefined && ev.is_error !== true))) return;
      const payload = ev.event === 'result' ? ev.result : ev;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        reportedError = true;
        return;
      }
      const res = payload as Record<string, unknown>;
      resetAtHint ??= extractStructuredResetHint(res) ?? extractStructuredResetHint(ev);
      if (typeof res.conversation_id === 'string') {
        sessionId = res.conversation_id;
      }
      status = typeof res.status === 'string' ? res.status : undefined;
      reportedError ||= status !== 'SUCCESS' || ev.is_error === true || res.is_error === true;
      if (typeof res.response === 'string') {
        responseText = res.response;
      }
      if (res.structured_output !== undefined) {
        structured = res.structured_output;
      }
      if (typeof res.error === 'string') {
        errorMessage = res.error;
      }
      if (Array.isArray(res.denied_actions) && res.denied_actions.length > 0) {
        deniedActions = res.denied_actions;
      }
    });

    if (status !== 'SUCCESS' || reportedError || exitCode !== 0) {
      const protocolError = status === undefined ? 'agy exited without a result status'
        : status !== 'SUCCESS' ? 'agy result status: ' + status
        : reportedError ? 'agy result reported an error' : '';
      const diagnosticParts = [errorMessage || (exitCode === 0 ? protocolError : ''), stderr];
      const diagnostic = joinNonEmpty(diagnosticParts);
      const classified = classifyError(diagnostic, resetAtHint);
      return buildCliFailure({
        diagnosticParts,
        bodyParts: [responseText],
        ...classified,
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    }

    if (deniedActions.length > 0 && !responseText.trim() && structured === undefined) {
      const summary = `Action denied in headless sandbox: ${JSON.stringify(deniedActions)}`;
      return buildCliFailure({
        diagnosticParts: [summary, stderr],
        error: 'failed',
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    }

    return {
      text: responseText,
      ...(structured !== undefined ? { json: structured } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  },
};
