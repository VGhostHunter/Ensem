import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { redactSecrets } from '@ensem/shared';
import { connectExisting } from './client.ts';
import { installCrashDiagnostics, recordDaemonEvent } from './diagnostics.ts';
import { createEnvironmentRefresh } from './environment.ts';
import { confirmDaemonOffline } from './lock.ts';
import { DaemonStopped, RPC_DAEMON_STOPPING, STARTUP_TIMEOUT_MS } from './protocol.ts';
import { startDaemon } from './server.ts';
import type { DaemonOptions, DaemonServer } from './server.ts';

export async function startOrJoinDaemon(opts: DaemonOptions): Promise<DaemonServer | undefined> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (true) {
    const owner = await startDaemon(opts);
    if (owner) return owner;
    // SQLITE_BUSY only proves contention. The other candidate may also have
    // lost its lock upgrade, or exited before publishing a usable endpoint.
    try {
      const peer = await connectExisting(opts.dataDir);
      peer.close();
      return undefined;
    } catch (error) {
      if (error instanceof DaemonStopped || Date.now() >= deadline) throw error;
    }
    await delay(50 + Math.random() * 50);
  }
}

function tellParent(value: object) {
  if (process.connected) process.send?.(value, () => { if (process.connected) process.disconnect?.(); });
}

async function main() {
  delete process.env.ELECTRON_RUN_AS_NODE;
  if (process.argv[2] === '--check-offline') {
    const dir = process.argv[3];
    if (!dir) throw new Error('A daemon data directory is required');
    console.log(confirmDaemonOffline(resolve(dir), false, undefined) ? 'offline' : 'owned');
    return;
  }
  const dir = process.argv[2];
  if (!dir) throw new Error('A daemon data directory is required');
  installCrashDiagnostics(dir);
  const rawPort = process.env.ENSEM_DAEMON_PORT;
  const port = rawPort === undefined ? undefined : Number(rawPort);
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error('Invalid ENSEM_DAEMON_PORT');
  const server = await startOrJoinDaemon({
    dataDir: resolve(dir), recoverInstanceId: process.argv[3], ...(port !== undefined ? { port } : {}),
    ...(process.platform === 'darwin' ? { refreshEnvironment: createEnvironmentRefresh(dir) } : {}),
  });
  if (server) {
    const close = () => { void server.close().catch(error => { recordDaemonEvent(dir, 'shutdownFailed', error); process.exitCode = 1; }); };
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
  }
  tellParent({ ok: true });
}

if (import.meta.main) void main().catch(error => {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  if (process.argv[2] && process.argv[2] !== '--check-offline' && !(error instanceof DaemonStopped)) {
    recordDaemonEvent(process.argv[2], 'startupFailed', error);
  }
  tellParent({ ok: false, message, ...(error instanceof DaemonStopped ? { code: RPC_DAEMON_STOPPING } : {}) });
  console.error(message);
  process.exitCode = 1;
});
