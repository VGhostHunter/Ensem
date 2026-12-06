import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

interface ExitReport {
  code: number | null;
  error?: string;
}

type SupervisorMessage = { type: 'ready' } | { type: 'started' } | ({ type: 'exit' } & ExitReport);

interface ProcessLaunch {
  canStart: () => boolean;
  begin?: () => void;
  confirm?: () => void;
}

export function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {}
  }
  try {
    process.kill(pid, signal);
  } catch {}
}

export function waitForProcessGroupExit(pgid: number | undefined, maxWaitMs = 150): Promise<boolean> {
  if (!pgid || process.platform === 'win32') return Promise.resolve(true);
  const deadline = Date.now() + maxWaitMs;
  return new Promise((resolve) => {
    const check = () => {
      try {
        process.kill(-pgid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          resolve(true);
          return;
        }
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

// The group leader waits for the owner's SQLite registration before starting the command.
// Its IPC channel is also the owner's lifetime signal, including abrupt parent exit.
export function spawnWorkspaceProcess(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  register?: (pgid: number) => void,
  launch?: ProcessLaunch,
) {
  const supervisor = fileURLToPath(new URL('./workspace-supervisor.ts', import.meta.url));
  const stripElectronRunAsNode = env.ELECTRON_RUN_AS_NODE === undefined;
  const supervisorEnv: NodeJS.ProcessEnv = {
    ...env,
    ELECTRON_RUN_AS_NODE: '1',
  };
  if (stripElectronRunAsNode) {
    supervisorEnv.ENSEM_STRIP_ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete supervisorEnv.ENSEM_STRIP_ELECTRON_RUN_AS_NODE;
  }
  const child = spawn(process.execPath, [supervisor, cmd, ...args], {
    cwd,
    env: supervisorEnv,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  let report: ExitReport | undefined;
  let authorized = false;
  let started = false;
  let launchFailure: { error: unknown } | undefined;
  child.on('message', (msg: SupervisorMessage) => {
    if (msg.type === 'exit') {
      report = msg;
      return;
    }
    try {
      if (msg.type === 'started') {
        started = true;
        launch?.confirm?.();
      } else if (!authorized && (launch?.canStart() ?? true)) {
        launch?.begin?.();
        if (launch && !launch.canStart()) return;
        authorized = true;
        child.send('start', (err) => {
          if (err) child.kill('SIGKILL');
        });
      }
    } catch (error) {
      launchFailure = { error };
      killProcessTree(child.pid, 'SIGKILL');
    }
  });
  if (child.pid !== undefined) {
    try {
      register?.(child.pid);
    } catch (err) {
      child.kill('SIGKILL');
      throw err;
    }
  }
  // Node's IPC overload types stdio as nullable even with all three streams piped above.
  return {
    child: child as ChildProcessWithoutNullStreams,
    exit: () => report,
    launchUnconfirmed: () => authorized && !started && report === undefined,
    launchFailure: () => launchFailure,
  };
}
