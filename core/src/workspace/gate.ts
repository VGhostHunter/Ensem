import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { redactSecrets } from '@ensem/shared';
import type { ProjectConfig } from '@ensem/shared';
import { BoundedTextBuffer, StreamRedactionBuffer } from '../agents/stream-buffer.ts';
import {
  killProcessTree,
  spawnWorkspaceProcess,
  waitForProcessGroupExit,
} from '../agents/workspace-process.ts';
import type { Workspace } from './git-exec.ts';
import { isLocalEnvFile } from './bridge.ts';
import { probeSeatbelt, renderGateSeatbeltProfile, SANDBOX_EXEC } from './seatbelt.ts';

export { renderGateSeatbeltProfile } from './seatbelt.ts';

type GateWorkspace = Pick<Workspace, 'projectDir' | 'path' | 'gitDir' | 'gitCommonDir'> & Pick<Partial<Workspace>, 'bridgedFiles'>;

export interface GateResult {
  ok: boolean;
  log: string;
  aborted?: boolean;
}

export interface RunGateOptions {
  supervise?: boolean;
  requireSeatbelt?: boolean;
  registerWorkspaceProcess?: (pgid: number) => void;
  forceSeatbeltUnavailableForTest?: boolean;
  ignoreVitestOuterSandboxAllowanceForTest?: boolean;
  dataDir?: string;
  signal?: AbortSignal;
}

let vitestOuterSandboxFallback = false;

/** Called exclusively from Vitest setupFiles when running tests inside an outer sandbox. */
export function enableVitestOuterSandboxFallbackForTest(): void {
  vitestOuterSandboxFallback = true;
}

const DEFAULT_GATE_TIMEOUT_MS = 180_000;
const MAX_GATE_LOG_CHARS = 32_768;
const GATE_HEAD_CHARS = 8_192;
const GATE_TAIL_CHARS = 22_528;
const SAFE_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NPM_CONFIG_CACHE',
  'PNPM_HOME',
  'NVM_DIR',
  'VOLTA_HOME',
  'FNM_DIR',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOROOT',
  'SDKROOT',
  'DEVELOPER_DIR',
  'PKG_CONFIG_PATH',
  'PYENV_ROOT',
  'VIRTUAL_ENV',
  'PYTHONPATH',
  'JAVA_HOME',
  'BUN_INSTALL',
  'DENO_DIR',
]);

const NETWORK_PROXY_ENV_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

export function scrubGateEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts?: { gateCacheDir?: string; allowNetwork?: boolean },
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { CI: '1' };
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (SAFE_ENV_ALLOWLIST.has(k) || (opts?.allowNetwork && NETWORK_PROXY_ENV_KEYS.has(k))) {
      clean[k] = v;
    }
  }
  if (opts?.gateCacheDir) {
    // Resolve shell-manager aliases before entering the profile. The real
    // toolchain can be readable while a symlink in a session cache is private.
    if (clean.PATH) {
      clean.PATH = [...new Set(clean.PATH.split(delimiter).map(dir => {
        if (!isAbsolute(dir)) return dir;
        try { return realpathSync(dir); } catch { return dir; }
      }))].join(delimiter);
    }
    clean.HOME = opts.gateCacheDir;
    clean.TMPDIR = opts.gateCacheDir;
    if (baseEnv.HOME) clean.RUSTUP_HOME ??= join(baseEnv.HOME, '.rustup');
    clean.GIT_CONFIG_GLOBAL = '/dev/null';
    clean.GIT_CONFIG_NOSYSTEM = '1';
    clean.XDG_CACHE_HOME = join(opts.gateCacheDir, 'xdg-cache');
    clean.GOCACHE = join(opts.gateCacheDir, 'go-build');
    clean.COREPACK_HOME = join(opts.gateCacheDir, 'corepack');
    clean.UV_CACHE_DIR = join(opts.gateCacheDir, 'uv');
    clean.NPM_CONFIG_CACHE = join(opts.gateCacheDir, 'npm');
  }
  return clean;
}

function createGateCacheDir(): string {
  return mkdtempSync(join(tmpdir(), 'ensem-gate-cache-'));
}

function runStepCommand(
  ws: GateWorkspace,
  command: string,
  timeoutMs: number,
  allowNetwork: boolean,
  extraWritableDirs: readonly string[],
  gateCacheDir: string,
  opts?: RunGateOptions,
): Promise<GateResult> {
  if (opts?.signal?.aborted) {
    return Promise.resolve({ ok: false, aborted: true, log: 'Gate aborted before command start' });
  }
  const probe = opts?.forceSeatbeltUnavailableForTest
    ? { ok: false, reason: 'Forced unavailable for test' }
    : probeSeatbelt();

  const requireSeatbelt =
    opts?.requireSeatbelt ??
    !(vitestOuterSandboxFallback && !opts?.ignoreVitestOuterSandboxAllowanceForTest);

  if (!probe.ok && requireSeatbelt) {
    return Promise.resolve({
      ok: false,
      log: `Gate sandbox boundary unavailable: ${probe.reason ?? 'sandbox-exec failed'}`,
    });
  }

  const writableDirs = [gateCacheDir, ...extraWritableDirs];

  return new Promise((resolve) => {
    const outputBuf = new BoundedTextBuffer({
      maxChars: MAX_GATE_LOG_CHARS,
      headChars: GATE_HEAD_CHARS,
      tailChars: GATE_TAIL_CHARS,
      label: 'gate log',
    });
    const capture = () => {
      const decoder = new StringDecoder('utf8');
      const scrubber = new StreamRedactionBuffer(chunk => outputBuf.append(chunk));
      return {
        write: (chunk: Buffer) => scrubber.push(decoder.write(chunk)),
        end: () => scrubber.push(decoder.end(), true),
      };
    };
    const stdout = capture();
    const stderr = capture();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let onSignalAbort: (() => void) | undefined;

    const useSeatbelt = probe.ok;
    const bin = useSeatbelt ? SANDBOX_EXEC : '/bin/sh';
    const args = useSeatbelt
      ? [
          '-p',
          renderGateSeatbeltProfile(ws.path, writableDirs, {
            allowNetwork,
            projectDir: ws.projectDir,
            ...(ws.gitDir !== undefined ? { gitDir: ws.gitDir } : {}),
            ...(ws.gitCommonDir !== undefined ? { gitCommonDir: ws.gitCommonDir } : {}),
            ...(opts?.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
            ...(allowNetwork ? { privateInputs: [
              ...(ws.bridgedFiles ?? []),
              ...readdirSync(ws.path).filter(isLocalEnvFile),
            ] } : {}),
          }),
          '/bin/sh',
          '-c',
          command,
        ]
      : ['-c', command];

    const env = scrubGateEnv(process.env, { gateCacheDir, allowNetwork });
    const supervised = opts?.supervise || opts?.registerWorkspaceProcess
      ? spawnWorkspaceProcess(bin, args, ws.path, env, opts.registerWorkspaceProcess, {
        canStart: () => !opts.signal?.aborted && !aborted && !timedOut && !settled,
      })
      : undefined;
    supervised?.child.stdin.end();
    const child =
      supervised?.child ??
      spawn(bin, args, {
        cwd: ws.path,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    const childPgid = child.pid;

    const killChildGroup = () => {
      killProcessTree(childPgid, 'SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    };

    const finish = (ok: boolean, log: string, isAborted = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onSignalAbort && opts?.signal) {
        opts.signal.removeEventListener('abort', onSignalAbort);
      }
      resolve({
        ok,
        log: redactSecrets(log),
        ...(isAborted ? { aborted: true } : {}),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChildGroup();
    }, timeoutMs);

    if (opts?.signal) {
      onSignalAbort = () => {
        aborted = true;
        killChildGroup();
      };
      if (opts.signal.aborted) {
        onSignalAbort();
      } else {
        opts.signal.addEventListener('abort', onSignalAbort, { once: true });
      }
    }

    child.stdout.on('data', stdout.write);
    child.stderr.on('data', stderr.write);
    child.on('error', (err) => {
      finish(false, `${outputBuf.toString()}\n${err.message}`.trim());
    });
    child.on('close', (code, signal) => {
      stdout.end();
      stderr.end();
      const report = supervised?.exit();
      if (aborted) {
        void waitForProcessGroupExit(childPgid).then(() => {
          finish(false, `${outputBuf.toString()}\n[gate aborted]`.trim(), true);
        });
        return;
      }
      if (timedOut) {
        void waitForProcessGroupExit(childPgid).then(() => {
          finish(false, `${outputBuf.toString()}\n[gate timeout after ${timeoutMs}ms]`.trim());
        });
        return;
      }
      const exitCode = report ? report.code : code;
      finish(exitCode === 0, [
        outputBuf.toString().trim(), report?.error,
        ...(exitCode === null && !report?.error ? ['Gate process ended without an exit status' + (signal ? ' (' + signal + ')' : '')] : []),
      ].filter(Boolean).join('\n'));
    });
  });
}

export async function runGate(
  ws: GateWorkspace,
  cfg: ProjectConfig,
  timeoutMs: number = DEFAULT_GATE_TIMEOUT_MS,
  opts?: RunGateOptions,
): Promise<GateResult> {
  const hasSetup = Boolean(cfg.setupCommand && cfg.setupCommand.trim().length > 0);
  const hasCheck = Boolean(cfg.checkCommand && cfg.checkCommand.trim().length > 0);
  if (!hasSetup && !hasCheck) {
    return { ok: true, log: '' };
  }

  const logs: string[] = [];
  const allowNetwork = Boolean(cfg.allowGateNetwork);
  const extraDirs = cfg.gateWritableDirs ?? [];
  const gateCacheDir = createGateCacheDir();

  try {
    if (hasSetup) {
      const setupRes = await runStepCommand(
        ws,
        cfg.setupCommand!,
        timeoutMs,
        allowNetwork,
        extraDirs,
        gateCacheDir,
        opts,
      );
      if (setupRes.log) logs.push(setupRes.log);
      if (!setupRes.ok) {
        return {
          ok: false,
          log: logs.join('\n'),
          ...(setupRes.aborted ? { aborted: true } : {}),
        };
      }
    }

    if (hasCheck) {
      const checkRes = await runStepCommand(
        ws,
        cfg.checkCommand!,
        timeoutMs,
        allowNetwork,
        extraDirs,
        gateCacheDir,
        opts,
      );
      if (checkRes.log) logs.push(checkRes.log);
      if (!checkRes.ok) {
        return {
          ok: false,
          log: logs.join('\n'),
          ...(checkRes.aborted ? { aborted: true } : {}),
        };
      }
    }

    return { ok: true, log: logs.join('\n') };
  } finally {
    await rm(gateCacheDir, { recursive: true, force: true }).catch(() => {});
  }
}
