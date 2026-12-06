import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProcessBirthProbe } from '../store/tx.ts';

const exec = promisify(execFile);
const CACHE_MS = 1_000;

export async function processBirthProbe(): Promise<ProcessBirthProbe> {
  let births = new Map<number, number>();
  let expiresAt = 0;
  let pending: Promise<void> | undefined;

  const refresh = () => pending ??= (async () => {
    try {
      const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,lstart='], {
        env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 1_000,
      });
      const snapshot = new Map<number, number>();
      for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (!match) continue;
        const birth = Date.parse(match[2]!.trim() + ' GMT');
        if (Number.isFinite(birth)) snapshot.set(Number(match[1]), birth);
      }
      births = snapshot;
    } catch {
      // An inaccessible start time is ambiguous. Keep live claims protected.
      births.clear();
    } finally {
      expiresAt = Date.now() + CACHE_MS;
      pending = undefined;
    }
  })();
  await refresh();
  return {
    pidBirthMs(pid) {
      if (Date.now() >= expiresAt) void refresh();
      return births.get(pid);
    },
  };
}
