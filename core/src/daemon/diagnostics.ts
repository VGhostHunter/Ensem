import { subscribe } from 'node:diagnostics_channel';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { formatWithOptions } from 'node:util';
import { redactSecrets } from '@ensem/shared';

export function recordDaemonEvent(dir: string, event: string, error?: unknown): void {
  try {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    const line = JSON.stringify({
      time: new Date().toISOString(), pid: process.pid, event,
      ...(error === undefined ? {} : { detail: redactSecrets(detail).slice(0, 8192) }),
    }) + '\n';
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, 'daemon.log');
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(line) > 1024 * 1024) {
      try { renameSync(path, path + '.1'); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    }
    // A fatal process may have no further event-loop turn to flush buffered output.
    appendFileSync(path, line, { mode: 0o600 });
  } catch {
    // Reporting a storage failure must not replace the original process failure.
    process.stderr.write('Unable to write Ensem daemon diagnostics\n');
  }
}

export function installCrashDiagnostics(dir: string): void {
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    const event = 'console.' + method;
    subscribe(event, args => {
      if (Array.isArray(args)) recordDaemonEvent(dir, event, formatWithOptions({ customInspect: false }, ...args));
    });
  }
  process.on('warning', warning => recordDaemonEvent(dir, 'warning', warning));
  process.once('uncaughtExceptionMonitor', (err, origin) => recordDaemonEvent(dir, origin, err));
  process.once('unhandledRejection', reason => {
    recordDaemonEvent(dir, 'unhandledRejection', reason);
    process.exit(1);
  });
}
