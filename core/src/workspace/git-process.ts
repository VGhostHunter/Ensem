import { spawn } from 'node:child_process';
import { killProcessTree } from '../agents/workspace-process.ts';

const GIT_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'XDG_CONFIG_HOME', 'EMAIL', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
] as const;

export function gitEnvironment(extra?: Readonly<Record<string, string>>, preserveUserIdentity = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of GIT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (!preserveUserIdentity) {
    env.GIT_AUTHOR_NAME ??= 'Ensem';
    env.GIT_AUTHOR_EMAIL ??= 'ensem@local';
    env.GIT_COMMITTER_NAME ??= 'Ensem';
    env.GIT_COMMITTER_EMAIL ??= 'ensem@local';
  }
  return { ...env, ...extra, GIT_TERMINAL_PROMPT: '0', ENSEM_GIT_HOOK_ENABLED: 'false' };
}

export type GitFailure = 'aborted' | 'timeout' | 'launch' | 'output_limit';

export interface GitExit {
  code: number;
  failure?: GitFailure;
  message?: string;
}

export function startGit(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  { signal, timeoutMs = 60_000 }: { signal?: AbortSignal; timeoutMs?: number } = {},
) {
  const child = spawn('git', args, { cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  let failure: GitFailure | undefined;
  let message: string | undefined;
  const stop = (reason: Exclude<GitFailure, 'launch'>) => {
    if (failure) return;
    failure = reason;
    message = reason === 'timeout' ? 'Git timed out after ' + timeoutMs + ' ms'
      : reason === 'aborted' ? 'Git operation canceled' : 'Git output exceeded the capture limit';
    killProcessTree(child.pid, 'SIGKILL');
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const abort = () => stop('aborted');
  const timer = setTimeout(() => stop('timeout'), timeoutMs);
  timer.unref();
  const closed = new Promise<GitExit>(resolve => {
    child.once('error', error => {
      failure ??= 'launch';
      message ??= error.message;
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ code: code ?? 128, ...(failure ? { failure } : {}), ...(message ? { message } : {}) });
    });
  });
  // An unsuccessful prepare or spawn can close stdin before the caller ends it.
  child.stdin.on('error', () => {});
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  return { child, closed, stop };
}
