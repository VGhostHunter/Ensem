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
  stableFields,
} from './shared.ts';

const CODESIGN_NOISE_RE = /SecCodeCheckValidity|codesign_util\.cc/;
const NOT_LOGGED_IN_RE = /missing_credential|no api key for provider|\b401\s+unauthorized\b/i;
const MODEL_UNAVAILABLE_RE =
  /unknown_model|has no configured model|model_not_found|model .* is not (?:available|supported)/i;
const RATE_LIMIT_RE =
  /rate[_\s-]?limit|\b429\b.*(?:too many|rate|limit)|insufficient_balance|quota exceeded/i;

function stripStderrNoise(stderr: string): string {
  return stderr
    .split('\n')
    .filter((line) => !CODESIGN_NOISE_RE.test(line))
    .join('\n')
    .trim();
}

function classifyError(diagnostic: string, resetAtHint?: number) {
  return classifyCliErrorWithTiming(diagnostic, {
    notLoggedInRe: NOT_LOGGED_IN_RE,
    rateLimitRe: RATE_LIMIT_RE,
    modelUnavailableRe: MODEL_UNAVAILABLE_RE,
    ...(resetAtHint !== undefined ? { resetAtHint } : {}),
  });
}

/**
 * dsh 的 agent-default-model 分别接收 provider 路由与模型 id，而 Ensem 的档案允许把
 * provider 写在模型串前缀上（如 `gateway/deepseek-chat`）。显式 provider
 * 字段优先；缺省时按首个 `/` 拆分，前缀只是模型 id 的一部分（无 `/`）时返回 undefined，
 * 交给 dsh 自己的默认模型。
 */
function modelRoute(profile: RunRequest<unknown>['profile']): { provider: string; model: string } | undefined {
  if (profile.provider !== undefined) {
    const prefix = `${profile.provider}/`;
    const model = profile.model.startsWith(prefix) ? profile.model.slice(prefix.length) : profile.model;
    return model ? { provider: profile.provider, model } : undefined;
  }
  const slash = profile.model.indexOf('/');
  if (slash <= 0 || slash === profile.model.length - 1) return undefined;
  return { provider: profile.model.slice(0, slash), model: profile.model.slice(slash + 1) };
}

export const dshAdapter: ChannelAdapter = {
  capabilities: {
    write: true,
    resume: true,
    structuredOutput: 'prompt',
    usage: 'tokens_only',
    interrupt: 'process_group',
    chat: {
      sandbox: 'read-only-tools',
      readScope: 'broader',
    },
  },

  build(req: RunRequest<unknown>): BuiltInvocation {
    // dsh CLI 语法为两层：dsh [--profile <name>] [launcher-options...] [app-args...]
    // --patch 属于外层 launcher 选项，必须置于 headless app 参数（--json 等）之前。
    const launcherArgs: string[] = ['--profile', 'headless'];
    let patchFile: string | undefined;
    // `default` 表示沿用 dsh profile 里的默认模型；能解析出 provider 时才下发临时 patch，
    // 否则不覆盖，避免把未知前缀当成路由名发给 dsh。
    const route = modelRoute(req.profile);
    const needsPatch = route !== undefined && route.model !== 'default';
    if (needsPatch) {
      patchFile = join(tmpdir(), `ensem-dsh-model-${randomUUID()}.patch.yml`);
      const yaml = [
        '- id: agent-default-model',
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        '  config:',
        `    provider: ${JSON.stringify(route.provider)}`,
        `    model: ${JSON.stringify(route.model)}`,
        '',
      ].join('\n');
      writeFileSync(patchFile, yaml);
      launcherArgs.push('--patch', patchFile);
    }

    const permMode = req.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only';
    const appArgs: string[] = [
      '--json',
      '--permission-mode',
      permMode,
      '--approval-policy',
      'never',
    ];
    if (req.resumeSessionId) {
      appArgs.push('--session-id', req.resumeSessionId);
    }
    appArgs.push('-');

    const args = [...launcherArgs, ...appArgs];

    // dsh 不支持原生 --json-schema 参数，通过提示词硬约束输出 JSON，再由 SubprocessRunner 校验重试。
    const prompt = req.schema
      ? [
          req.prompt,
          '',
          `Respond with ONLY a raw JSON object (no markdown fences, no commentary) conforming strictly to this JSON Schema: ${JSON.stringify(toStrictJsonSchema(req.schema))}`,
        ].join('\n')
      : req.prompt;

    const cleanup = patchFile
      ? () => {
          rmSync(patchFile, { force: true });
        }
      : undefined;

    return { cmd: 'dsh', args, stdin: prompt, ...(cleanup ? { cleanup } : {}) };
  },

  extractStreamChunk(rawChunk: string): string {
    const pieces: string[] = [];
    forEachJsonLine(rawChunk, (ev) => {
      if (ev.type === 'text' && typeof ev.text === 'string') {
        pieces.push(ev.text);
      }
    });
    return pieces.join('');
  },

  extractProgressKeys(rawChunk: string): string[] {
    const keys: string[] = [];
    forEachJsonLine(rawChunk, (event) => {
      if (event.type === 'text' && typeof event.text === 'string' && event.text.trim()) {
        keys.push(JSON.stringify(['text', event.text]));
        return;
      }
      if (event.type !== 'tool' && event.type !== 'tool_call' && event.type !== 'tool_result' &&
          !(event.type === 'status' && event.phase === 'step_end')) return;
      const fields = stableFields(event, ['id', 'tool_id', 'toolId', 'tool_call_id', 'toolCallId', 'step', 'step_id', 'stepId', 'task', 'task_id', 'taskId']);
      const step = stableFields(event.step, ['id', 'step_id', 'stepId']);
      const task = stableFields(event.task, ['id', 'task_id', 'taskId']);
      const tool = stableFields(event.tool, ['id', 'tool_call_id', 'toolCallId']);
      if (Object.keys(fields).length || Object.keys(step).length || Object.keys(task).length || Object.keys(tool).length) {
        keys.push(JSON.stringify([event.type, event.phase, event.status, fields, step, task, tool]));
      }
    });
    return keys;
  },

  parse(stdout: string, stderr: string, exitCode: number | null): Partial<RunResult<unknown>> {
    const cleanedStderr = stripStderrNoise(stderr);
    let sessionId: string | undefined;
    let finalText: string | undefined;
    let hasFinal = false;
    let resetAtHint: number | undefined;
    const textParts: string[] = [];
    const cliErrors: string[] = [];

    forEachJsonLine(stdout, (ev) => {
      resetAtHint ??= extractStructuredResetHint(ev);
      if (ev.type === 'session' && typeof ev.sessionId === 'string') {
        sessionId = ev.sessionId;
      }
      if (ev.type === 'text' && typeof ev.text === 'string') {
        textParts.push(ev.text);
      }
      if (ev.type === 'error') {
        cliErrors.push(typeof ev.message === 'string' && ev.message.trim()
          ? ev.message : 'dsh emitted an error event');
      }
      if (ev.type === 'final') {
        hasFinal = true;
        if (typeof ev.sessionId === 'string') sessionId = ev.sessionId;
        if (typeof ev.text === 'string') finalText = ev.text;
      }
    });

    const text = finalText || textParts.join('');
    if (exitCode !== 0 || cliErrors.length > 0 || !hasFinal) {
      if (exitCode === 0 && cliErrors.length === 0) cliErrors.push('dsh exited before emitting a final event');
      const diagnosticParts = [...cliErrors, cleanedStderr];
      const classified = classifyError(joinNonEmpty(diagnosticParts), resetAtHint);
      return buildCliFailure({
        diagnosticParts,
        bodyParts: [text],
        ...classified,
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    }

    return {
      text,
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  },
};
