import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { confirmDaemonOffline, existingEndpoint, readEndpoint } from './lock.ts';
import { createRpcClient } from '@ensem/shared';
import type { RpcClientCore, RpcNotificationListener } from '@ensem/shared';
import { DAEMON_CLOSE, DaemonStopped, Disconnected, RPC_DAEMON_STOPPING, STARTUP_TIMEOUT_MS } from './protocol.ts';
import { RunStateSchema } from './results.ts';
import type { RpcMethod, RpcResult, RunState } from './results.ts';

export { DaemonStopped, Disconnected };
export class RpcClient {
  readonly #socket: WebSocket;
  readonly #core: RpcClientCore;
  readonly #onClose = new Set<() => void>();
  readonly #closed = Promise.withResolvers<Error>();

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    this.#core = createRpcClient(text => {
      socket.send(text, error => {
        // Classify transport failure once the socket reports its close frame.
        if (error && socket.readyState === WebSocket.OPEN) socket.terminate();
      });
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', (code, reason) => {
      const orderly = this.#core.stopping || (code === DAEMON_CLOSE.code && reason.toString() === DAEMON_CLOSE.reason);
      const error = orderly ? new DaemonStopped() : new Disconnected();
      this.#closed.resolve(error);
      this.#core.fail(error);
      for (const f of this.#onClose) f();
    });
    socket.on('message', raw => {
      if (!this.#core.receive(raw.toString())) socket.terminate();
    });
  }

  static connect(port: number, token: string): Promise<RpcClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket('ws://127.0.0.1:' + port, {
        headers: token ? { authorization: 'Bearer ' + token } : {},
        handshakeTimeout: 1500, perMessageDeflate: false,
      });
      socket.once('error', reject);
      socket.once('open', () => { socket.off('error', reject); resolve(new RpcClient(socket)); });
    });
  }

  call<M extends RpcMethod>(method: M, params: object = {}, timeoutMs?: number): Promise<RpcResult<M>> {
    if (this.#socket.readyState !== WebSocket.OPEN) return this.#closed.promise.then(error => { throw error; });
    return this.#core.call(method, params, timeoutMs);
  }

  onNotification(listener: RpcNotificationListener): () => void {
    return this.#core.onNotification(listener);
  }

  async waitForRun(runId: string, onRunning?: (projectId: string) => void): Promise<RunState> {
    // Listen before reading the snapshot so a fast completion cannot be missed.
    const changed = Promise.withResolvers<void>();
    let terminal: RunState | undefined;
    const off = this.onNotification((name, p) => {
      if (name === 'run.updated' && p.runId === runId) {
        const parsed = RunStateSchema.safeParse(p);
        if (!parsed.success) { this.#socket.terminate(); return; }
        if (parsed.data.state !== 'running') {
          terminal = parsed.data;
          changed.resolve();
        }
      }
    });
    this.#onClose.add(changed.resolve);
    try {
      const get = () => this.call('runs.get', { runId });
      let state = await get();
      if (state?.state === 'running') {
        onRunning?.(state.projectId);
        await changed.promise;
        state = terminal ?? await get();
      }
      if (!state) throw new Error('Unknown daemon run: ' + runId);
      return state;
    } catch (error) {
      if (terminal) return terminal;
      if (error instanceof DaemonStopped) throw new DaemonStopped(runId);
      throw error;
    } finally {
      off();
      this.#onClose.delete(changed.resolve);
    }
  }

  close(): void { this.#socket.close(); }
}

export type DaemonConnection = RpcClient & { readonly instanceId: string };

export async function connectExisting(dir: string): Promise<DaemonConnection> {
  const token = readFileSync(join(dir, 'token'), 'utf8').trim();
  const endpoint = readEndpoint(dir);
  const client = await RpcClient.connect(endpoint.port, token);
  try {
    const status = await client.call('daemon.status', {}, 2000);
    if (status.instanceId !== endpoint.instanceId) throw new Error('Daemon instance changed');
    return Object.assign(client, { instanceId: status.instanceId });
  } catch (error) { client.close(); throw error; }
}

async function launch(dir: string, recoverInstanceId?: string): Promise<void> {
  const main = fileURLToPath(new URL('./main.ts', import.meta.url));
  const args = recoverInstanceId === undefined ? [main, dir] : [main, dir, recoverInstanceId];
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const ready = Promise.withResolvers<void>();
  child.once('error', ready.reject);
  child.once('exit', (code, signal) => ready.reject(new Error('Daemon exited before handshake: ' + (signal ?? code))));
  child.once('message', (message: { ok?: boolean; code?: number; message?: string }) => {
    if (message.ok) ready.resolve();
    else if (message.code === RPC_DAEMON_STOPPING) ready.reject(new DaemonStopped());
    else ready.reject(new Error(message.message ?? 'Daemon startup failed'));
  });
  const timer = setTimeout(() => ready.reject(new Error('Daemon startup timed out')), STARTUP_TIMEOUT_MS);
  try { await ready.promise; }
  finally {
    clearTimeout(timer);
    if (child.connected) child.disconnect();
    child.unref();
  }
}

export async function connectOrStart(dir: string, recoverInstanceId?: string): Promise<DaemonConnection> {
  try { return await connectExisting(dir); }
  catch (error) { if (error instanceof DaemonStopped) throw error; }
  await launch(dir, recoverInstanceId);
  // The child has either published or authenticated an existing owner.
  try { return await connectExisting(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DaemonStopped();
    throw error;
  }
}

async function connectForManagement(dir: string, retire: boolean) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  for (;;) {
    const endpoint = existingEndpoint(dir);
    if (confirmDaemonOffline(dir, retire, endpoint?.instanceId)) return undefined;
    let failure: unknown;
    if (endpoint) {
      try { return await connectExisting(dir); }
      catch (error) { failure = error; }
    }
    if (Date.now() >= deadline) {
      throw new Error('Daemon holds its lock but is unreachable' + (failure instanceof Error ? ': ' + failure.message : ''));
    }
    await delay(50);
  }
}

export async function daemonStatus(dir: string) {
  const rpc = await connectForManagement(dir, false);
  if (!rpc) return undefined;
  try { return await rpc.call('daemon.status'); } finally { rpc.close(); }
}

export async function stopExisting(dir: string): Promise<boolean> {
  const rpc = await connectForManagement(dir, true);
  if (!rpc) return false;
  try { await rpc.call('daemon.stop'); } finally { rpc.close(); }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try { if (readEndpoint(dir).instanceId !== rpc.instanceId) return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    await delay(25);
  }
  throw new Error('Daemon is still draining requests');
}
