import { spawn } from 'node:child_process';

// Only this detached group leader can authorize termination of its entire process group.
function stopGroup(): void {
  process.kill(-process.pid, 'SIGKILL');
}

let reported = false;
const finish = (code: number | null, error?: string) => {
  if (reported) return;
  reported = true;
  if (process.connected) process.send!({ type: 'exit', code, error }, stopGroup);
  else stopGroup();
};

process.once('disconnect', stopGroup);
process.once('SIGTERM', () => finish(null));
process.once('message', authorization => {
  if (reported) return;
  if (authorization !== 'start' || !process.connected) return stopGroup();
  const [cmd, ...args] = process.argv.slice(2);
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (childEnv.ENSEM_STRIP_ELECTRON_RUN_AS_NODE === '1') {
    delete childEnv.ENSEM_STRIP_ELECTRON_RUN_AS_NODE;
    delete childEnv.ELECTRON_RUN_AS_NODE;
  }
  const cli = spawn(cmd!, args, { stdio: 'inherit', env: childEnv });
  // The PID is set by spawn itself. Send the confirmation before any exit
  // report, including when SIGTERM arrives right after the CLI was created.
  if (cli.pid !== undefined) process.send!({ type: 'started' });
  cli.once('error', (err: NodeJS.ErrnoException) => finish(null, err.code));
  cli.once('exit', code => finish(code));
});
if (!process.connected) stopGroup();
else process.send!({ type: 'ready' });
