import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DaemonStopped } from './protocol.ts';

export interface DaemonEndpoint {
  instanceId: string;
  pid: number;
  port: number;
}

export function readEndpoint(dataDir: string): DaemonEndpoint {
  const value: DaemonEndpoint = JSON.parse(readFileSync(join(dataDir, 'daemon.json'), 'utf8'));
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      !Number.isInteger(value.pid) || !value.instanceId) {
    throw new Error('Invalid daemon endpoint');
  }
  return value;
}

function writePrivateFile(path: string, value: string): void {
  const staging = path + '.' + randomUUID();
  try {
    writeFileSync(staging, value, { mode: 0o600, flag: 'wx' });
    renameSync(staging, path);
  } finally {
    rmSync(staging, { force: true });
  }
}

export function existingEndpoint(dataDir: string): DaemonEndpoint | undefined {
  try { return readEndpoint(dataDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function tryExclusiveLock(dataDir: string, secureFile = false) {
  // SQLite owns the OS file lock for the lifetime of this connection. A killed
  // owner releases it automatically. Retaining the inode avoids stale-lock unlink races.
  const path = join(dataDir, 'daemon.lock');
  const lock = new DatabaseSync(path);
  try {
    if (secureFile) chmodSync(path, 0o600);
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    const code = (error as { errcode?: number }).errcode;
    if (code === 5 || code === 6) return undefined;
    throw error;
  }
  return lock;
}

function retireEndpoint(dir: string) {
  rmSync(join(dir, 'daemon.json'), { force: true });
  rmSync(join(dir, 'token'), { force: true });
}

export function confirmDaemonOffline(dir: string, retire: boolean, observedId: string | undefined): boolean {
  if (!statSync(join(dir, 'daemon.lock'), { throwIfNoEntry: false }) && !existingEndpoint(dir)) return true;
  const lock = tryExclusiveLock(dir);
  if (!lock) return false;
  try {
    if (retire && existingEndpoint(dir)?.instanceId === observedId) retireEndpoint(dir);
    return true;
  } finally { lock.close(); }
}

export function acquireDaemonLock(dataDir: string, recoverInstanceId?: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lock = tryExclusiveLock(dataDir, true);
  if (!lock) return undefined;
  const endpointFile = join(dataDir, 'daemon.json');
  const instanceId = randomUUID();
  const token = randomBytes(32).toString('hex');
  if (recoverInstanceId !== undefined) {
    try {
      if (readEndpoint(dataDir).instanceId !== recoverInstanceId) throw new DaemonStopped();
    } catch (error) {
      lock.close();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DaemonStopped();
      throw error;
    }
  }
  let heartbeat: NodeJS.Timeout | undefined;
  let published = false;
  let released = false;
  return {
    instanceId, token,
    publish(port: number) {
      const endpoint: DaemonEndpoint = { instanceId, pid: process.pid, port };
      // Retain the prior crash record until a successor can listen. Publish the
      // new address before its token so readers cannot send a new token to an old port.
      writePrivateFile(endpointFile, JSON.stringify(endpoint));
      published = true;
      writePrivateFile(join(dataDir, 'token'), token + '\n');
      heartbeat = setInterval(() => {
        const now = new Date();
        // Heartbeat is advisory. Only the kernel lock confers ownership.
        try { utimesSync(endpointFile, now, now); } catch { /* data directory unavailable */ }
      }, 5000);
      heartbeat.unref();
    },
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      try { if (published) retireEndpoint(dataDir); } finally { lock.close(); }
    },
  };
}
