#!/usr/bin/env node
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { resolveDataDir } from '../app-data.ts';
import { connectOrStart, daemonStatus, DaemonStopped, Disconnected, stopExisting } from '../daemon/client.ts';
import { printUsage, renderExecutionOutcome, runCli } from './cli.ts';
import { createRemoteCli, InterruptedRun, terminalResult } from './remote.ts';

function extractDataDirAndArgv(rawArgv: string[]): { dataDir: string; argv: string[] } {
  const argv: string[] = [];
  let customDir: string | undefined;
  for (let i = 0; i < rawArgv.length; i++) {
    const tok = rawArgv[i]!;
    if (tok === '--data-dir' && i + 1 < rawArgv.length) {
      customDir = rawArgv[i + 1]!;
      i += 1;
      continue;
    }
    argv.push(tok);
  }
  return { dataDir: resolveDataDir(customDir), argv };
}

async function main(): Promise<void> {
  const { dataDir, argv } = extractDataDirAndArgv(process.argv.slice(2));
  const [first] = argv;
  if (!first || first === '--help' || first === '-h' || first === 'help') {
    printUsage();
    return;
  }

  if (first === 'daemon') {
    if (argv[1] === 'stop') {
      if (!await stopExisting(dataDir)) console.log('Ensem daemon is not running');
    } else if (argv[1] === 'status') {
      const status = await daemonStatus(dataDir);
      if (!status) throw new Error('Ensem daemon is not running');
      console.log(JSON.stringify(status));
    } else if (argv[1] === 'keep-awake') {
      const state = argv[2];
      if (argv.length > 3 || (state !== undefined && state !== 'on' && state !== 'off')) {
        throw new Error('Usage: ensem daemon keep-awake [on|off]');
      }
      const rpc = await connectOrStart(dataDir);
      try {
        const result = await rpc.call('daemon.keepAwake', state === undefined ? {} : { enabled: state === 'on' });
        console.log(result.enabled ? 'on' : 'off');
      } finally { rpc.close(); }
    } else throw new Error('Usage: ensem daemon status|stop|keep-awake [on|off]');
    return;
  }
  const rpc = await connectOrStart(dataDir);
  if (first === 'runs') {
    try {
      const runId = argv[2];
      if (!runId || !['get', 'wait'].includes(argv[1] ?? '')) throw new Error('Usage: ensem runs get|wait <runId>');
      if (argv[1] === 'get') {
        const state = await rpc.call('runs.get', { runId });
        if (!state) throw new Error('Unknown daemon run: ' + runId);
        console.log(JSON.stringify(state));
      } else {
        let off: (() => void) | undefined;
        try {
          const state = await rpc.waitForRun(runId, projectId => {
            off = rpc.onNotification((method, progress) => {
              if (method === 'project.progress' && progress.projectId === projectId && typeof progress.message === 'string') {
                console.log(progress.message);
              }
            });
            console.log('[run] id=' + runId);
          });
          process.exitCode = renderExecutionOutcome(terminalResult(state), console.log, console.error);
        } finally { off?.(); }
      }
    } finally { rpc.close(); }
    return;
  }
  const remote = createRemoteCli(rpc, dataDir);
  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const promptLine = isTty
    ? async (question: string) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await rl.question(question);
        } finally {
          rl.close();
        }
      }
    : undefined;

  try {
    const code = await runCli(argv, {
      app: remote.app,
      probeChannels: true,
      ...(promptLine ? { promptLine } : {}),
    });
    process.exitCode = code;
  } finally {
    remote.close();
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  if (error instanceof Disconnected || error instanceof InterruptedRun) {
    const { dataDir } = extractDataDirAndArgv(process.argv.slice(2));
    console.error('Daemon log: ' + join(dataDir, 'daemon.log'));
  }
  process.exitCode = error instanceof InterruptedRun || error instanceof DaemonStopped ? 2 : 1;
});
