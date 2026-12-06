import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export type StartCaffeinate = () => ChildProcess | undefined;

function caffeinate(): ChildProcess | undefined {
  if (process.platform !== 'darwin') return undefined;
  // Binding the assertion to the daemon PID also releases it after SIGKILL.
  return spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
}

export class KeepAwake {
  readonly #startCaffeinate: StartCaffeinate;
  readonly #reportError: (error: unknown) => void;
  #needed = false;
  #closed = false;
  #child: ChildProcess | undefined;
  #exited: Promise<void> | undefined;

  constructor(reportError: (error: unknown) => void, startCaffeinate = caffeinate) {
    this.#reportError = reportError;
    this.#startCaffeinate = startCaffeinate;
  }

  setNeeded(needed: boolean): void {
    if (this.#closed || this.#needed === needed) return;
    this.#needed = needed;
    if (needed) {
      this.#start();
    } else if (this.#child && !this.#child.killed) {
      this.#child.kill();
    }
  }

  async close(): Promise<void> {
    this.setNeeded(false);
    this.#closed = true;
    await this.#exited;
  }

  #start(): void {
    if (this.#child) return;
    let child: ChildProcess | undefined;
    try { child = this.#startCaffeinate(); } catch (error) {
      this.#reportError(error);
      return;
    }
    if (!child) return;
    this.#child = child;
    let failed = false;
    child.on('error', error => {
      failed = true;
      this.#reportError(error);
    });
    this.#exited = new Promise<void>(resolve => {
      child.once('close', (code, signal) => {
        this.#child = undefined;
        this.#exited = undefined;
        resolve();
        if (!this.#needed) return;
        // Busy may resume while the previous assertion is still exiting.
        if (child.killed) this.#start();
        else if (!failed) this.#reportError(new Error('caffeinate exited while busy (' + (signal ?? code) + ')'));
      });
    });
  }
}
