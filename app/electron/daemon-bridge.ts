import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import {
  createRpcClient,
  DaemonStopped,
  Disconnected,
  RPC_DAEMON_STOPPING,
  RPC_METHOD_NOT_FOUND,
  STARTUP_TIMEOUT_MS,
  ENSEM_VERSION,
} from '@ensem/shared';
import type { RpcMethod, RpcResult } from '@ensem/shared';
import type { DaemonHandshakeState } from '../src/shell/desktop-api.ts';

interface EndpointFile {
  instanceId: string;
  pid: number;
  port: number;
}

export interface BearerRpcProbe {
  call<M extends RpcMethod>(method: M, params?: object, timeoutMs?: number): Promise<RpcResult<M>>;
  close(): void;
}

export interface DaemonCoordinatorDeps {
  dataDir: string;
  expectedVersion?: string;
  probeEndpoint?: (target: { port: number; token: string }) => Promise<BearerRpcProbe>;
  spawnDaemon?: (dataDir: string, recoverInstanceId?: string) => Promise<void>;
  confirmOffline?: (dataDir: string) => Promise<boolean>;
}

type DaemonStatus = RpcResult<'daemon.status'>;
type OwnerInspection =
  | { kind: 'live'; token: string; status: DaemonStatus; probe: BearerRpcProbe }
  | { kind: 'offline'; staleInstanceId?: string | undefined }
  | { kind: 'blocked'; message: string };

const daemonEntry = fileURLToPath(new URL('../../core/src/daemon/main.ts', import.meta.url));
const execFileAsync = promisify(execFile);

function readEndpointFile(dataDir: string): EndpointFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, 'daemon.json'), 'utf8')) as EndpointFile;
    if (
      !Number.isInteger(raw.port) ||
      raw.port < 1 ||
      raw.port > 65535 ||
      !Number.isInteger(raw.pid) ||
      raw.pid < 1 ||
      typeof raw.instanceId !== 'string' ||
      !raw.instanceId
    ) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

function readTokenFile(dataDir: string): string | null {
  try {
    const token = readFileSync(join(dataDir, 'token'), 'utf8').trim();
    return token || null;
  } catch {
    return null;
  }
}

function daemonRuntime() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const command = process.versions.electron ? (env.ENSEM_NODE_BINARY ?? 'node') : process.execPath;
  return { command, env };
}

async function defaultConfirmOffline(dataDir: string): Promise<boolean> {
  const { command, env } = daemonRuntime();
  const { stdout } = await execFileAsync(command, [daemonEntry, '--check-offline', dataDir], {
    env,
    timeout: 2000,
  });
  return stdout.trim() === 'offline';
}

function isOlderVersion(version: string | undefined, expected: string): boolean {
  const numericVersion = /^\d+\.\d+\.\d+$/;
  if (!version || !numericVersion.test(version) || !numericVersion.test(expected)) return false;
  const parts = version.split('.').map(Number);
  for (const [index, next] of expected.split('.').map(Number).entries()) {
    const current = parts[index]!;
    if (current !== next) return current < next;
  }
  return false;
}

function defaultProbeEndpoint(target: { port: number; token: string }): Promise<BearerRpcProbe> {
  return new Promise((resolveProbe, rejectProbe) => {
    const socket = new WebSocket(`ws://127.0.0.1:${target.port}`, {
      headers: { authorization: `Bearer ${target.token}` },
      handshakeTimeout: 1500,
      perMessageDeflate: false,
    });
    const rpc = createRpcClient((frame) => {
      socket.send(frame, (err) => {
        if (err && socket.readyState === WebSocket.OPEN) socket.terminate();
      });
    });
    socket.on('error', (err) => {
      rpc.fail(err instanceof Error ? err : new Disconnected());
    });
    socket.on('close', () => {
      rpc.fail(rpc.stopping ? new DaemonStopped() : new Disconnected());
    });
    socket.on('message', (raw) => {
      if (!rpc.receive(raw.toString())) socket.terminate();
    });
    socket.once('error', rejectProbe);
    socket.once('open', () => {
      socket.off('error', rejectProbe);
      resolveProbe({
        call: (method, params = {}, timeoutMs) => rpc.call(method, params, timeoutMs),
        close: () => socket.close(),
      });
    });
  });
}

async function defaultSpawnDaemon(dataDir: string, recoverInstanceId?: string): Promise<void> {
  const { command, env } = daemonRuntime();
  const args =
    recoverInstanceId === undefined ? [daemonEntry, dataDir] : [daemonEntry, dataDir, recoverInstanceId];
  const child = spawn(command, args, {
    detached: true,
    env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const ready = Promise.withResolvers<void>();
  child.once('error', ready.reject);
  child.once('exit', (code, signal) =>
    ready.reject(new Error(`Daemon exited before handshake: ${signal ?? code}`)),
  );
  child.once('message', (msg: { ok?: boolean; code?: number; message?: string }) => {
    if (msg.ok) ready.resolve();
    else if (msg.code === RPC_DAEMON_STOPPING) ready.reject(new DaemonStopped());
    else ready.reject(new Error(msg.message ?? 'Daemon startup failed'));
  });
  const timer = setTimeout(
    () => ready.reject(new Error('Daemon startup timed out')),
    STARTUP_TIMEOUT_MS,
  );
  try {
    await ready.promise;
  } finally {
    clearTimeout(timer);
    if (child.connected) child.disconnect();
    child.unref();
  }
}

export class DaemonLifecycleCoordinator {
  readonly #dataDir: string;
  readonly #expectedVersion: string;
  readonly #probe: (target: { port: number; token: string }) => Promise<BearerRpcProbe>;
  readonly #spawn: (dataDir: string, recoverInstanceId?: string) => Promise<void>;
  readonly #confirmOffline: (dataDir: string) => Promise<boolean>;
  #queue: Promise<unknown> = Promise.resolve();
  #lastState: DaemonHandshakeState | null = null;

  constructor(deps: DaemonCoordinatorDeps) {
    this.#dataDir = resolve(deps.dataDir);
    this.#expectedVersion = deps.expectedVersion ?? ENSEM_VERSION;
    this.#probe = deps.probeEndpoint ?? defaultProbeEndpoint;
    this.#spawn = deps.spawnDaemon ?? defaultSpawnDaemon;
    this.#confirmOffline = deps.confirmOffline ?? defaultConfirmOffline;
  }

  get currentState(): DaemonHandshakeState | null {
    return this.#lastState;
  }

  ensureConnected(startIfOffline = true): Promise<DaemonHandshakeState> {
    const run = this.#queue.then(
      () => this.#negotiate(startIfOffline),
    ).catch((err: unknown): DaemonHandshakeState => ({
      mode: 'error',
      message: err instanceof Error ? err.message : String(err),
    }));
    this.#queue = run.catch(() => {});
    return run.then((state) => {
      this.#lastState = state;
      return state;
    });
  }

  async callDaemon<M extends RpcMethod>(method: M, params: object = {}): Promise<RpcResult<M>> {
    const endpoint = readEndpointFile(this.#dataDir);
    const token = readTokenFile(this.#dataDir);
    if (!endpoint || !token) {
      throw new Error('Daemon endpoint is unavailable.');
    }
    const probe = await this.#probe({ port: endpoint.port, token });
    try {
      const status = await probe.call('daemon.status', {}, 2000);
      if (status.instanceId !== endpoint.instanceId || status.port !== endpoint.port ||
          this.#lastState?.mode !== 'connected' || status.instanceId !== this.#lastState.instanceId) {
        throw new Error('Daemon instance changed during request.');
      }
      return await probe.call(method, params, 5000);
    } finally {
      probe.close();
    }
  }

  async #probeLiveOwner(): Promise<OwnerInspection> {
    const endpointPath = join(this.#dataDir, 'daemon.json');
    const lockPath = join(this.#dataDir, 'daemon.lock');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!existsSync(lockPath) && !existsSync(endpointPath)) return { kind: 'offline' };
      const endpoint = readEndpointFile(this.#dataDir);
      const token = readTokenFile(this.#dataDir);
      if (endpoint && token) {
        let probe: BearerRpcProbe | undefined;
        try {
          probe = await this.#probe({ port: endpoint.port, token });
          const status = await probe.call('daemon.status', {}, 2000);
          const current = readEndpointFile(this.#dataDir);
          if (status.instanceId === endpoint.instanceId && status.port === endpoint.port &&
              current?.instanceId === endpoint.instanceId && readTokenFile(this.#dataDir) === token) {
            return { kind: 'live', token, status, probe };
          }
        } catch {
          // An owner can rotate its endpoint and token between reads.
        }
        probe?.close();
      }
      if (attempt < 4) await delay(75);
    }
    const observed = readEndpointFile(this.#dataDir);
    let offline: boolean;
    try {
      offline = await this.#confirmOffline(this.#dataDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'EPERM' || code === 'EACCES') {
        return { kind: 'blocked', message: `确认后台是否离线时权限受限（${code}）。请检查应用运行权限后重新检测。` };
      }
      throw error;
    }
    if (offline) {
      const current = readEndpointFile(this.#dataDir);
      if (current?.instanceId === observed?.instanceId) {
        return { kind: 'offline', staleInstanceId: current?.instanceId };
      }
    }
    return { kind: 'blocked', message: '后台正在启动、退出或无法鉴权，请稍后重新检测。' };
  }

  async #waitForRetireDrain(retiredInstanceId: string): Promise<void> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const cur = readEndpointFile(this.#dataDir);
      if (!cur || cur.instanceId !== retiredInstanceId) return;
      await delay(30);
    }
  }

  async #negotiate(startIfOffline: boolean): Promise<DaemonHandshakeState> {
    const inspected = await this.#probeLiveOwner();
    if (inspected.kind !== 'live') return this.#connectOrStart(inspected, startIfOffline);
    const { status, probe } = inspected;
    const state = this.#rendererState(inspected);
    if (!startIfOffline || state.mode !== 'connected' || !state.canRetire ||
        !isOlderVersion(status.version, this.#expectedVersion)) {
      probe.close();
      return state;
    }
    try {
      const result = await probe.call('daemon.retire', {}, 2000);
      if (!result.retired) return state;
    } catch (err) {
      if ((err as { code?: number }).code === RPC_METHOD_NOT_FOUND) {
        return { ...state, canRetire: false, outdatedNotice: this.#manualUpgradeNotice };
      }
      if (err instanceof DaemonStopped || err instanceof Disconnected) {
        probe.close();
        return this.#connectOrStart(await this.#probeLiveOwner(), startIfOffline);
      }
      throw err;
    } finally {
      probe.close();
    }
    await this.#waitForRetireDrain(status.instanceId);
    return this.#connectOrStart(await this.#probeLiveOwner(), startIfOffline);
  }

  async #connectOrStart(inspected: OwnerInspection, startIfOffline: boolean): Promise<DaemonHandshakeState> {
    if (inspected.kind === 'blocked') return { mode: 'error', message: inspected.message };
    if (inspected.kind === 'offline') {
      if (!startIfOffline) return { mode: 'error', message: '后台已停止。点击「重新检测」可重新启动。' };
      try {
        await this.#spawn(this.#dataDir, inspected.staleInstanceId);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'EPERM' || code === 'EACCES') {
          return { mode: 'error', message: `启动本地后台时权限受限（${code}）。请检查应用运行权限后重新检测。` };
        }
        if (!(error instanceof DaemonStopped)) throw error;
      }
      return this.#connectOrStart(await this.#probeLiveOwner(), false);
    }
    const { probe } = inspected;
    probe.close();
    return this.#rendererState(inspected);
  }

  readonly #manualUpgradeNotice = '当前后台不支持自动空闲退役，可在空闲时手动重启换代。';

  #rendererState({ status, token }: Extract<OwnerInspection, { kind: 'live' }>): DaemonHandshakeState {
    const features = new Set(status.features ?? []);
    if (!features.has('browser-subprotocol')) {
      return {
        mode: 'legacy-incompatible',
        instanceId: status.instanceId,
        pid: status.pid,
        port: status.port,
        version: status.version ?? null,
        guidance:
          '当前 CLI 后台缺少桌面连接能力。请等在途任务完成，再在终端执行 `ensem daemon stop`，然后点击「重新检测」。',
      };
    }
    const canRetire = features.has('retire');
    const outdated = isOlderVersion(status.version, this.#expectedVersion);
    const outdatedNotice = outdated && canRetire
      ? '当前后台有新版可用，可重新检测并在空闲时换代。'
      : outdated || !status.version ? this.#manualUpgradeNotice : null;
    return {
      mode: 'connected',
      rpcUrl: `ws://127.0.0.1:${status.port}`,
      token,
      instanceId: status.instanceId,
      pid: status.pid,
      port: status.port,
      version: status.version ?? '未知',
      canRetire,
      outdatedNotice,
    };
  }
}
