// Wire constants shared by the daemon, the CLI and the desktop client.
// Sent before draining, including to clients with an outstanding admission.
export const DAEMON_STOPPING = 'daemon.stopping';
export const RPC_DAEMON_STOPPING = -32001;
export const RPC_METHOD_NOT_FOUND = -32601;
export const STARTUP_TIMEOUT_MS = 15_000;
// Existing T2.1 servers already send this WebSocket close frame.
export const DAEMON_CLOSE = { code: 1001, reason: 'Daemon closing' } as const;
// Browser clients authenticate with `new WebSocket(url, [RPC_SUBPROTOCOL, token])`.
export const RPC_SUBPROTOCOL = 'ensem-rpc';
// Shared protocol/daemon build version advertised in `daemon.status`.
export const ENSEM_VERSION = '0.3.6';
// Capability names advertised through `daemon.status.features`.
export const DAEMON_FEATURES = [
  'browser-subprotocol', 'retire', 'projects-changed', 'worktrees-resolve', 'desktop-chat', 'project-workbench', 'inbox-pending-count',
] as const;
export type DaemonFeature = (typeof DAEMON_FEATURES)[number];

export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class DaemonStopped extends Error {
  constructor(runId?: string) {
    super(runId ? 'Daemon stopped. Check run ' + runId + ' with "ensem runs get ' + runId + '".' : 'Ensem daemon is stopping');
  }
}

export class Disconnected extends Error {
  constructor() { super('Lost connection to the Ensem daemon'); }
}
