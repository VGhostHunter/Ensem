import { DAEMON_STOPPING, DaemonStopped, RPC_DAEMON_STOPPING } from './protocol.ts';
import { parseRpcResult } from './results.ts';
import type { RpcMethod, RpcResult } from './results.ts';

export type RpcNotificationListener = (method: string, params: Record<string, unknown>) => void;

export interface RpcClientCore {
  call<M extends RpcMethod>(method: M, params?: object, timeoutMs?: number): Promise<RpcResult<M>>;
  onNotification(listener: RpcNotificationListener): () => void;
  /** Feed one inbound text frame. Returns false when the frame is not valid JSON. */
  receive(text: string): boolean;
  /** Reject every pending and future call with `error`. Idempotent. */
  fail(error: Error): void;
  /** True once the daemon announced it is stopping. */
  readonly stopping: boolean;
}

/**
 * Transport-neutral JSON-RPC 2.0 client. The caller owns the socket: it hands
 * outbound frames to `send`, feeds inbound frames to `receive`, and reports
 * the closing error through `fail`. No `node:*` imports, so the CLI, the
 * Electron renderer and jsdom tests share it.
 */
export function createRpcClient(send: (text: string) => void): RpcClientCore {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  const listeners = new Set<RpcNotificationListener>();
  let closedError: Error | undefined;
  let stopping = false;
  let nextId = 0;

  return {
    get stopping() { return stopping; },

    call<M extends RpcMethod>(method: M, params: object = {}, timeoutMs?: number): Promise<RpcResult<M>> {
      if (closedError) return Promise.reject(closedError);
      const id = ++nextId;
      const result = Promise.withResolvers<unknown>();
      pending.set(id, result);
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        pending.delete(id);
        result.reject(new Error('Daemon request timed out: ' + method));
      }, timeoutMs);
      try {
        send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (error) {
        pending.delete(id);
        result.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return result.promise.then(value => parseRpcResult(method, value)).finally(() => clearTimeout(timer));
    },

    onNotification(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    receive(text) {
      let packet;
      try { packet = JSON.parse(text); } catch { return false; }
      if (packet?.jsonrpc !== '2.0') return true;
      if (typeof packet.method === 'string' && packet.params && typeof packet.params === 'object') {
        if (packet.method === DAEMON_STOPPING) stopping = true;
        for (const f of [...listeners]) f(packet.method, packet.params);
        return true;
      }
      const entry = pending.get(packet.id);
      if (!entry) return true;
      pending.delete(packet.id);
      if (packet.error?.code === RPC_DAEMON_STOPPING) {
        stopping = true;
        entry.reject(new DaemonStopped());
      } else if (packet.error) {
        entry.reject(Object.assign(new Error(packet.error.message), { code: packet.error.code }));
      } else entry.resolve(packet.result);
      return true;
    },

    fail(error) {
      closedError ??= error;
      for (const p of pending.values()) p.reject(closedError);
      pending.clear();
    },
  };
}
