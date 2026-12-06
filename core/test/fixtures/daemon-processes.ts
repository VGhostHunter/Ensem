import { execFile } from 'node:child_process';
import type { ChildProcess, ExecFileOptions } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
const daemonEntry = fileURLToPath(new URL('../../src/daemon/main.ts', import.meta.url));
const shutdownGraceMs = 2000;

function isAlive(pid: number): boolean {
  try { return process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function watchTestOwner(registry: string, owner: number): void {
  // Register before the daemon can publish a listener. Closing the registry
  // prevents late launches even when their initiating CLI has already exited.
  try { writeFileSync(join(registry, String(process.pid)), '', { flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') process.exit(1);
    throw error;
  }
  if (!existsSync(registry) || !isAlive(owner)) process.exit(1);
  const watch = setInterval(() => {
    if (existsSync(registry) && isAlive(owner)) return;
    clearInterval(watch);
    // Bound the drain when the server is waiting on asynchronous work.
    setTimeout(() => process.exit(1), shutdownGraceMs).unref();
    process.kill(process.pid, 'SIGTERM');
  }, 50);
  watch.unref();
}

// The real CLI passes NODE_OPTIONS to every detached daemon, including retries.
const registry = process.env.ENSEM_TEST_DAEMON_REGISTRY;
if (registry && process.argv[1] === daemonEntry) watchTestOwner(registry, Number(process.env.ENSEM_TEST_DAEMON_OWNER));

export class TestDaemonProcesses {
  #root: string | undefined;
  #closing: Promise<void> | undefined;
  readonly #children = new Map<ChildProcess, Promise<void>>();

  env(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    if (this.#closing) throw new Error('Test process scope is closing');
    if (!this.#root) {
      this.#root = mkdtempSync(join(tmpdir(), 'ensem-daemon-scope-'));
      mkdirSync(join(this.#root, 'running'));
    }
    return {
      ...env,
      NODE_OPTIONS: [`--import=${import.meta.url}`, env.NODE_OPTIONS].filter(Boolean).join(' '),
      ENSEM_DAEMON_PORT: '0',
      ENSEM_TEST_DAEMON_REGISTRY: join(this.#root, 'running'),
      ENSEM_TEST_DAEMON_OWNER: String(process.pid),
    };
  }

  cli(dataDir: string, options: ExecFileOptions = {}) {
    return (...args: string[]) => {
      const result = exec(process.execPath, [cliEntry, '--data-dir', dataDir, ...args], {
        ...options, env: this.env(options.env), encoding: 'utf8',
      });
      this.track(result.child);
      return result;
    };
  }

  track<T extends ChildProcess>(child: T): T {
    const closed = new Promise<void>(resolve => child.once('close', () => {
      this.#children.delete(child);
      resolve();
    }));
    this.#children.set(child, closed);
    return child;
  }

  close(): Promise<void> {
    return this.#closing ??= this.#reap();
  }

  async #reap(): Promise<void> {
    const root = this.#root;
    const closedRegistry = root && join(root, 'closed');
    if (root && closedRegistry) renameSync(join(root, 'running'), closedRegistry);

    const children = [...this.#children];
    for (const [child] of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.all(children.map(([, closed]) => closed));
    if (!root || !closedRegistry) return;

    // An endpoint can disappear or belong to a different instance. Wait for
    // each registered process to exit before callers remove test data.
    const deadline = Date.now() + shutdownGraceMs + 2000;
    let live = readdirSync(closedRegistry).map(Number).filter(isAlive);
    while (live.length && Date.now() < deadline) {
      await delay(25);
      live = live.filter(isAlive);
    }
    if (live.length) throw new Error(`Test daemons did not exit: ${live.join(', ')}`);
    rmSync(root, { recursive: true, force: true });
  }
}
