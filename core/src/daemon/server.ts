import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { redactSecrets } from '@ensem/shared';
import { SubprocessRunner } from '../agents/runner.ts';
import { AppService } from '../app/index.ts';
import type { AppServiceDeps } from '../app/index.ts';
import { Inbox } from '../inbox.ts';
import { defaultProfiles } from '../models/registry.ts';
import { openStore } from '../store/repos.ts';
import type { ProcessBirthProbe } from '../store/tx.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { selectWsSubprotocol, verifyWsHandshake } from './auth.ts';
import { acquireDaemonLock } from './lock.ts';
import { recordDaemonEvent } from './diagnostics.ts';
import { processBirthProbe } from './process-birth.ts';
import {
  DAEMON_CLOSE,
  DAEMON_FEATURES,
  DAEMON_STOPPING,
  RPC_DAEMON_STOPPING,
  RpcError,
  ENSEM_VERSION,
} from './protocol.ts';
import { recoverInterrupted } from './recovery.ts';
import { createRouter } from './rpc.ts';
import { Runs } from './runs.ts';
import { KeepAwake } from './sleep.ts';
import type { StartCaffeinate } from './sleep.ts';

export interface DaemonServer {
  port: number;
  close(): Promise<void>;
}

function listen(
  port: number,
  token: string,
  allowedOrigins?: readonly string[],
): Promise<WebSocketServer> {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port,
    perMessageDeflate: false,
    maxPayload: 1024 * 1024,
    handleProtocols(protocols) {
      return selectWsSubprotocol(protocols);
    },
    verifyClient({ origin, req }, done) {
      const protoHeader = req.headers['sec-websocket-protocol'];
      const verdict = verifyWsHandshake(
        {
          authorization: req.headers.authorization,
          secWebSocketProtocol: Array.isArray(protoHeader) ? protoHeader.join(', ') : protoHeader,
          origin,
          url: req.url,
        },
        token,
        allowedOrigins,
      );
      if (verdict.ok) {
        done(true);
      } else {
        done(false, verdict.code, verdict.message);
      }
    },
  });
  return new Promise((resolve, reject) => {
    wss.once('error', reject);
    wss.once('listening', () => { wss.off('error', reject); resolve(wss); });
  });
}

async function openListener(
  port: number | undefined,
  token: string,
  allowedOrigins?: readonly string[],
) {
  try { return await listen(port ?? 47821, token, allowedOrigins); }
  catch (error) {
    if (port !== undefined || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    return listen(0, token, allowedOrigins);
  }
}

export type DaemonOptions = { dataDir: string; port?: number; recoverInstanceId?: string | undefined;
  allowedOrigins?: readonly string[];
  processBirth?: ProcessBirthProbe;
  version?: string | null;
  features?: readonly string[] | null;
  refreshEnvironment?: (force?: boolean) => Promise<void>; startCaffeinate?: StartCaffeinate } &
  Partial<Pick<AppServiceDeps, 'runner' | 'workspace' | 'profiles' | 'modelsConfigPath' | 'probeChannels' | 'execProbe' | 'execDiscover' | 'discoveryCacheTtlMs' | 'timeoutMs'>>;

async function openDaemonStore(dataDir: string, instance: string, probe: ProcessBirthProbe) {
  const deadline = performance.now() + 5_000;
  const path = join(dataDir, 'ensem.db');
  for (;;) {
    try {
      return openStore(path, { daemonInstance: instance, processBirth: probe, busyTimeoutMs: 0 });
    } catch (error) {
      const { errcode } = error as { errcode?: number };
      if (errcode === undefined || ![5, 6].includes(errcode & 0xff) || performance.now() >= deadline) throw error;
      await delay(50);
    }
  }
}

export async function startDaemon(opts: DaemonOptions): Promise<DaemonServer | undefined> {
  const owner = acquireDaemonLock(opts.dataDir, opts.recoverInstanceId);
  if (!owner) return undefined;
  let store: ReturnType<typeof openStore> | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    await opts.refreshEnvironment?.();
    const probe = opts.processBirth?.pidBirthMs ? opts.processBirth : { ...await processBirthProbe(), ...opts.processBirth };
    const db = await openDaemonStore(opts.dataDir, owner.instanceId, probe);
    store = db;
    const workspace = opts.workspace ?? new GitWorkspaceManager({ legacyWorktreesRoot: join(opts.dataDir, 'worktrees') });
    await recoverInterrupted(db, workspace);
    const awake = new KeepAwake(error => recordDaemonEvent(opts.dataDir, 'caffeinateFailed', error), opts.startCaffeinate);
    let keepAwakeEnabled = db.getKeepAwake();
    const updateAssertion = () => awake.setNeeded(keepAwakeEnabled && Boolean(service?.needsKeepAwake));
    const inbox = new Inbox(db, { pollIntervalMs: 0, onWaitingChange: updateAssertion });
    const modelsConfigPath = opts.modelsConfigPath ?? join(opts.dataDir, 'models.json');
    let service: AppService | undefined;
    let listener: WebSocketServer | undefined;
    const handlers = new Set<Promise<void>>();
    const inFlightRpcs = new Set<symbol>();
    let shuttingDown = false;
    let closing: Promise<void> | undefined;
    const send = (socket: WebSocket, packet: object) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.terminate(); return; }
      socket.send(JSON.stringify(packet));
    };
    const notify = (method: string, params: object) => {
      if (!listener) return;
      for (const socket of listener.clients) send(socket, { jsonrpc: '2.0', method, params });
    };
    const runs = new Runs(db, state => notify('run.updated', state), error => recordDaemonEvent(opts.dataDir, 'runPersistenceFailed', error));
    function close(): Promise<void> {
      shuttingDown = true;
      closing ??= (async () => {
        const wss = listener;
        const stopped = new Promise<void>(resolve => {
          if (wss) wss.close(() => resolve());
          else resolve();
        });
        const assertion = Promise.allSettled([awake.close()]);
        let awakeStopped: Awaited<typeof assertion>[number] | undefined;
        try {
          notify(DAEMON_STOPPING, { instanceId: owner!.instanceId });
          service?.close();
          await Promise.allSettled([...handlers]);
          await service?.waitForIdle();
          await runs.drain();
        } finally {
          try {
            if (wss) {
              for (const socket of wss.clients) socket.close(DAEMON_CLOSE.code, DAEMON_CLOSE.reason);
              const forceClose = setTimeout(() => { for (const socket of wss.clients) socket.terminate(); }, 500);
              try { await stopped; } finally { clearTimeout(forceClose); }
            }
            [awakeStopped] = await assertion;
          } finally {
            try { inbox.close(); }
            finally { try { db.close(); } finally { owner!.release(); } }
            recordDaemonEvent(opts.dataDir, 'stopped');
          }
        }
        if (awakeStopped?.status === 'rejected') throw awakeStopped.reason;
      })();
      return closing;
    }
    cleanup = close;
    const closeSoon = () => {
      shuttingDown = true;
      setImmediate(() => {
        void close().catch(error => recordDaemonEvent(opts.dataDir, 'shutdownFailed', error));
      });
    };
    const app = service = new AppService({
      ...opts, store: db, inbox, runner: opts.runner ?? new SubprocessRunner(),
      modelsConfigPath,
      profiles: opts.profiles ?? defaultProfiles(modelsConfigPath),
      workspace, onActiveTasksChange: updateAssertion,
      onBackgroundError: (event, error) => recordDaemonEvent(opts.dataDir, event, error),
      probeChannels: opts.probeChannels ?? true,
    });
    const wss = listener = await openListener(opts.port, owner.token, opts.allowedOrigins);
    const address = wss.address();
    if (typeof address !== 'object' || !address) throw new Error('Missing loopback listener');
    const resolvedVersion = opts.version === undefined ? ENSEM_VERSION : opts.version;
    const resolvedFeatures = opts.features === undefined ? [...DAEMON_FEATURES] : opts.features;
    const info = {
      pid: process.pid,
      port: address.port,
      instanceId: owner.instanceId,
      ...(resolvedVersion !== null ? { version: resolvedVersion } : {}),
      ...(resolvedFeatures !== null ? { features: [...resolvedFeatures] } : {}),
    };
    app.onInboxChange(({ id, projectId, threadId, incubationId, kind, status }) => notify('inbox.changed', {
      id, projectId, ...(threadId ? { threadId } : {}), ...(incubationId ? { incubationId } : {}), kind, status,
    }));
    app.onRequirementChange(({ id, projectId, phase, status }) => notify('requirement.updated', { id, projectId, phase, status }));
    app.onProjectsChange(({ reason, projectId }) => notify('projects.changed', {
      reason, ...(projectId ? { projectId } : {}),
    }));
    app.onProgress(({ projectId, message }) => notify('project.progress', { projectId, message: redactSecrets(message).slice(0, 4000) }));
    app.chats.onMessageAdded(({ threadId, message }) => notify('message.added', { threadId, message }));
    app.chats.onChatUpdated(({ threadId, thread, turn }) => notify('chat.updated', {
      threadId, status: thread.status, ...(turn ? { turn: { id: turn.id, status: turn.status, nextIndex: turn.nextIndex } } : {}),
    }));
    await app.chats.recover();
    const retireEnabled = resolvedFeatures === null ? false : resolvedFeatures.includes('retire');
    const route = createRouter(app, runs, {
      status: () => info,
      stop: closeSoon,
      ...(retireEnabled
        ? {
            retire: reqToken => {
              const reasons: string[] = [];
              if (shuttingDown || closing) reasons.push('closing');
              for (const tok of inFlightRpcs) {
                if (tok !== reqToken) {
                  reasons.push('in_flight_rpc');
                  break;
                }
              }
              if (app.hasLiveWork()) reasons.push('live_work');
              if (runs.hasActive()) reasons.push('active_runs');
              if (reasons.length > 0) return { retired: false as const, reasons };
              closeSoon();
              return { retired: true as const };
            },
          }
        : {}),
      keepAwake: enabled => {
        if (enabled !== undefined && enabled !== keepAwakeEnabled) {
          db.setKeepAwake(enabled);
          keepAwakeEnabled = enabled;
          updateAssertion();
        }
        return { enabled: keepAwakeEnabled };
      },
      refreshEnvironment: opts.refreshEnvironment,
    });

    async function handle(reqToken: symbol, socket: WebSocket, text: string, binary: boolean): Promise<void> {
      let id: string | number | null = null;
      let notification = false;
      try {
        if (binary) throw new RpcError(-32600, 'Expected a JSON text frame');
        let packet;
        try { packet = JSON.parse(text); } catch { throw new RpcError(-32700, 'Invalid JSON'); }
        if (!packet || packet.jsonrpc !== '2.0' || typeof packet.method !== 'string' ||
            (packet.id !== undefined && typeof packet.id !== 'string' && !Number.isSafeInteger(packet.id))) {
          throw new RpcError(-32600, 'Invalid JSON-RPC request');
        }
        id = packet.id ?? null;
        notification = packet.id === undefined;
        if ((shuttingDown || closing) && packet.method !== 'runs.get') throw new RpcError(RPC_DAEMON_STOPPING, 'Daemon is stopping');
        const result = await route(packet.method, packet.params === undefined ? {} : packet.params, reqToken);
        if (!notification) send(socket, { jsonrpc: '2.0', id, result: result ?? null });
      } catch (error) {
        if (!notification) send(socket, { jsonrpc: '2.0', id, error: {
          code: error instanceof RpcError ? error.code : -32000,
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
        } });
      }
    }
    wss.on('connection', socket => {
      socket.on('error', () => socket.terminate());
      socket.on('message', (raw, binary) => {
        const reqToken = Symbol('rpc');
        inFlightRpcs.add(reqToken);
        const work = handle(reqToken, socket, raw.toString(), binary).finally(() => {
          inFlightRpcs.delete(reqToken);
        });
        handlers.add(work);
        void work.then(() => handlers.delete(work), () => handlers.delete(work));
      });
    });
    owner.publish(info.port);
    recordDaemonEvent(opts.dataDir, 'started');
    return { port: info.port, close };
  } catch (error) {
    try {
      if (cleanup) await cleanup();
      else { try { store?.close(); } finally { owner.release(); } }
    } catch (failure) { recordDaemonEvent(opts.dataDir, 'startupCleanupFailed', failure); }
    throw error;
  }
}
