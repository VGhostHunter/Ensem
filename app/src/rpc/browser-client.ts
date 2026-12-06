import {
  createRpcClient,
  DAEMON_CLOSE,
  DaemonStopped,
  Disconnected,
  RPC_SUBPROTOCOL,
} from '@ensem/shared';
import type { RpcMethod, RpcNotificationListener, RpcResult } from '@ensem/shared';

export interface DesktopRpcClient {
  call<M extends RpcMethod>(method: M, params?: object, timeoutMs?: number): Promise<RpcResult<M>>;
  onNotification(listener: RpcNotificationListener): () => void;
  readonly closed: Promise<Error>;
  close(): void;
}

export function connectBrowserRpcClient(
  rpcUrl: string,
  token: string,
  WebSocketCtor: typeof WebSocket = globalThis.WebSocket,
): Promise<DesktopRpcClient> {
  return new Promise((resolveClient, rejectClient) => {
    const socket = new WebSocketCtor(rpcUrl, [RPC_SUBPROTOCOL, token]);
    const closed = Promise.withResolvers<Error>();
    const openingTimer = setTimeout(() => {
      rejectClient(new Error('桌面端连接后台超时。'));
      socket.close();
    }, 5000);
    const core = createRpcClient((frame) => {
      socket.send(frame);
    });

    let opened = false;

    socket.addEventListener('open', () => {
      clearTimeout(openingTimer);
      if (socket.protocol !== RPC_SUBPROTOCOL) {
        rejectClient(new Error('后台未确认桌面连接协议。'));
        socket.close();
        return;
      }
      opened = true;
      resolveClient({
        call<M extends RpcMethod>(
          method: M,
          params: object = {},
          timeoutMs = 10_000,
        ): Promise<RpcResult<M>> {
          if (socket.readyState !== WebSocketCtor.OPEN) {
            return Promise.reject(core.stopping ? new DaemonStopped() : new Disconnected());
          }
          return core.call(method, params, timeoutMs);
        },
        onNotification(listener: RpcNotificationListener): () => void {
          return core.onNotification(listener);
        },
        closed: closed.promise,
        close(): void {
          socket.close();
        },
      });
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        if (!core.receive(event.data)) {
          socket.close();
        }
      }
    });

    socket.addEventListener('error', () => {
      if (!opened) {
        clearTimeout(openingTimer);
        rejectClient(new Error('无法建立桌面端到后台的连接。'));
        socket.close();
      }
    });

    socket.addEventListener('close', (event) => {
      clearTimeout(openingTimer);
      const orderly =
        core.stopping ||
        (event.code === DAEMON_CLOSE.code && event.reason === DAEMON_CLOSE.reason);
      const err = orderly ? new DaemonStopped() : new Disconnected();
      core.fail(err);
      closed.resolve(err);
      if (!opened) {
        rejectClient(err);
      }
    });
  });
}
