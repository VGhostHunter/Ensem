import { execFile, spawn } from 'node:child_process';
import type { ChildProcess, ExecFileOptions } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createRpcClient, RPC_SUBPROTOCOL } from '@ensem/shared';
import { TestDaemonProcesses } from '../../test/fixtures/daemon-processes.ts';
import { AppService } from '../app/index.ts';
import { FakeRunner } from '../agents/fake.ts';
import { createRemoteCli } from '../cli/remote.ts';
import { openStore } from '../store/repos.ts';
import { probeSeatbelt } from '../workspace/seatbelt.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { DaemonStopped, Disconnected, RpcClient, connectExisting, stopExisting } from './client.ts';
import { acquireDaemonLock, readEndpoint } from './lock.ts';
import { startOrJoinDaemon } from './main.ts';
import type { RunReceipt } from './results.ts';
import { startDaemon } from './server.ts';
import type { DaemonOptions, DaemonServer } from './server.ts';
import { ChatEngine } from './chat.ts';
import { isClaimOwnerAlive } from '../store/tx.ts';

const exec = promisify(execFile);
const dirs: string[] = [];
const servers: DaemonServer[] = [];
const clients: RpcClient[] = [];
let processes: TestDaemonProcesses;

beforeEach(() => { processes = new TestDaemonProcesses(); });

function cliFor(dir: string, options?: ExecFileOptions) {
  return processes.cli(dir, options);
}

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-daemon-'));
  dirs.push(dir);
  return dir;
}
async function start(dir: string, runner = new FakeRunner({}), options?: Pick<DaemonOptions, 'processBirth'>) {
  const server = await startDaemon({ ...options, dataDir: dir, port: 0, runner, probeChannels: false,
    workspace: new GitWorkspaceManager({ worktreesRoot: join(dir, 'test-worktrees'), legacyWorktreesRoot: join(dir, 'worktrees') }) });
  if (!server) throw new Error('lock unexpectedly held');
  servers.push(server);
  return server;
}
async function connect(dir: string) {
  const client = await connectExisting(dir);
  clients.push(client);
  return client;
}
function spawnTestDaemon(dir: string, crashAfter?: string) {
  const fixture = resolve(import.meta.dirname, '../../test/fixtures/daemon.ts');
  const child = processes.track(spawn(process.execPath, [fixture, dir, ...(crashAfter ? [crashAfter] : [])], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  }));
  const exit = once(child, 'exit');
  const ready = Promise.race([once(child, 'message'), exit.then(() => { throw new Error('fixture failed to start'); })]);
  return { child, exit, ready };
}

async function registerProject(rpc: RpcClient, params: object) {
  const result = await rpc.call('projects.add', params);
  if (!('project' in result)) throw new Error(result.message);
  return result;
}

async function addTestProject(rpc: RpcClient): Promise<string> {
  const { project } = await registerProject(rpc, {
    dir: temp(), allowInit: true, allowedModels: ['claude-opus', 'gpt-codex'],
  });
  return project.id;
}

it('reports a stopped chat failure over RPC and counts its escalation until archive', async () => {
  const dir = temp();
  writeFileSync(join(dir, 'chats'), 'directory temporarily unavailable');
  await start(dir);
  const rpc = await connect(dir);
  const created = await rpc.call('chats.create', { participants: ['claude-opus'], mainModel: 'claude-opus' });
  if (!created.ok) throw new Error('expected thread creation');
  const threadId = created.thread.id;
  expect(await rpc.call('inbox.pendingCount')).toBe(0);
  const sent = await rpc.call('chats.send', { threadId, requestId: 'bad-directory', text: 'Test a failed turn' });
  if (sent.status !== 'accepted') throw new Error('expected turn admission');
  expect(await rpc.call('chats.waitTurn', { threadId, turnId: sent.turn.id }))
    .toMatchObject({ status: 'failed', turn: { status: 'stopped' } });
  expect(await rpc.call('inbox.pendingCount')).toBe(1);
  expect(readFileSync(join(dir, 'daemon.log'), 'utf8')).toContain('chatTurnFailed');
  expect(await rpc.call('chats.archive', { threadId })).toMatchObject({ ok: true });
  expect(await rpc.call('inbox.pendingCount')).toBe(0);
});

it('persists project renewal policies across RPC reconnect and daemon restart', async () => {
  const dir = temp();
  const server = await start(dir);
  const rpc = await connect(dir);
  const projectId = await addTestProject(rpc);
  const otherId = await addTestProject(rpc);
  for (const callBudget of [1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(rpc.call('project.updateConfig', { projectId, patch: { callBudget } })).rejects.toMatchObject({ code: -32602 });
  }
  const defaults = { initialSeconds: 240, extensionSeconds: 60, maxSeconds: 600 };
  const policy = { initialSeconds: 90, extensionSeconds: 15, maxSeconds: 90 };
  const modelScopes = [{ channel: 'codex', model: 'gpt-5.3-codex' }];
  expect((await rpc.call('projects.get', { projectId }))?.config.renewalPolicy).toEqual(defaults);
  expect(await rpc.call('project.updateConfig', { projectId, patch: { renewalPolicy: policy, modelScopes } })).toMatchObject({
    ok: true, project: { allowedModels: ['gpt-codex'], config: { renewalPolicy: policy, modelScopes } },
  });
  for (const invalid of [
    { ...policy, initialSeconds: 0 },
    { ...policy, extensionSeconds: 1.5 },
    { ...policy, maxSeconds: 89 },
    { ...policy, maxSeconds: 2147484 },
  ]) {
    await expect(rpc.call('project.updateConfig', { projectId, patch: { renewalPolicy: invalid } })).rejects.toMatchObject({ code: -32602 });
  }
  rpc.close();
  await server.close();
  await start(dir);
  const reconnected = await connect(dir);
  expect((await reconnected.call('projects.get', { projectId }))?.config).toMatchObject({ renewalPolicy: policy, modelScopes });
  expect(await reconnected.call('projects.list')).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: projectId, config: expect.objectContaining({ renewalPolicy: policy }) }),
    expect.objectContaining({ id: otherId, config: expect.objectContaining({ renewalPolicy: defaults }) }),
  ]));
});

afterEach(async () => {
  const directories = dirs.splice(0);
  for (const client of clients.splice(0)) client.close();
  const results = await Promise.allSettled([...servers.splice(0).map(server => server.close()), processes.close()]);
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (failures.length) throw new AggregateError(failures, 'Failed to stop test daemons');
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
});

it('checks the token at upgrade and validates calls before changing state', async () => {
  const dir = temp();
  const server = await start(dir);
  expect(statSync(join(dir, 'token')).mode & 0o777).toBe(0o600);
  for (const token of ['', 'wrong']) {
    await expect(RpcClient.connect(server.port, token)).rejects.toThrow(/401/);
  }
  const rpc = await connect(dir);
  // @ts-expect-error Exercise an unknown method from an untyped client.
  await expect(rpc.call('unknown.method')).rejects.toMatchObject({ code: -32601 });
  await expect(rpc.call('projects.add', { dir: temp(), allowInit: 'false' })).rejects.toMatchObject({ code: -32602 });
  expect(await rpc.call('projects.list')).toEqual([]);
  expect(await startDaemon({ dataDir: dir, port: 0 })).toBeUndefined();
  await server.close();
  await start(dir);
  expect(await (await connect(dir)).call('projects.list')).toEqual([]);
});

it('daemon server accepts Sec-WebSocket-Protocol token with allowed origin and rejects untrusted origin', async () => {
  const dir = temp();
  const server = await start(dir);
  const token = readFileSync(join(dir, 'token'), 'utf8').trim();
  const baseUrl = `ws://127.0.0.1:${server.port}`;

  const openBrowserSocket = (url: string, protocols: string[], origin?: string) =>
    new Promise<{ socket: WebSocket; responseProtocol: string | undefined }>((resolveSocket, rejectSocket) => {
      let responseProtocol: string | undefined;
      const ws = new WebSocket(url, protocols, origin !== undefined ? { origin } : undefined);
      ws.on('upgrade', (res) => {
        const header = res.headers['sec-websocket-protocol'];
        responseProtocol = Array.isArray(header) ? header.join(', ') : header;
      });
      ws.once('error', rejectSocket);
      ws.once('open', () => {
        ws.off('error', rejectSocket);
        resolveSocket({ socket: ws, responseProtocol });
      });
    });

  await expect(
    openBrowserSocket(baseUrl, [RPC_SUBPROTOCOL, token], 'https://evil.example'),
  ).rejects.toThrow(/403/);
  await expect(
    openBrowserSocket(baseUrl, [RPC_SUBPROTOCOL, token]),
  ).rejects.toThrow(/403/);
  await expect(
    openBrowserSocket(baseUrl, [RPC_SUBPROTOCOL, 'wrong-token'], 'http://127.0.0.1:5173'),
  ).rejects.toThrow(/401/);
  await expect(
    openBrowserSocket(`${baseUrl}?token=${token}`, [RPC_SUBPROTOCOL, token], 'http://127.0.0.1:5173'),
  ).rejects.toThrow(/401/);

  const { socket, responseProtocol } = await openBrowserSocket(
    baseUrl,
    [RPC_SUBPROTOCOL, token],
    'http://localhost:5173',
  );
  try {
    expect(socket.protocol).toBe(RPC_SUBPROTOCOL);
    expect(responseProtocol).toBe(RPC_SUBPROTOCOL);
    expect(responseProtocol).not.toContain(token);

    const browserClient = createRpcClient((frame) => socket.send(frame));
    socket.on('message', (raw) => {
      browserClient.receive(raw.toString());
    });
    const status = await browserClient.call('daemon.status');
    expect(status.port).toBe(server.port);
  } finally {
    socket.close();
  }
});

it('daemon.retire rejects while another RPC, inbox waiter, chat turn, incubation, or run is active and atomically closes when only itself is in flight', async () => {
  const dir = temp();
  const discoverGate = Promise.withResolvers<void>();
  const discoverStarted = Promise.withResolvers<void>();
  const chatGate = Promise.withResolvers<void>();
  const chatStarted = Promise.withResolvers<void>();
  const incGate = Promise.withResolvers<void>();
  const incStarted = Promise.withResolvers<void>();

  const runner = new FakeRunner({
    'gpt-codex': [
      // 1. Fast writer asks question -> pauses on inbox waiter
      {
        sessionId: 'w1',
        json: { summary: 'Need answer', filesTouched: [], questionsForUser: ['Proceed?'] },
      },
      // 2. Fast writer writes NOTE.md after answer
      {
        sessionId: 'w1',
        onRun: (req) => {
          writeFileSync(join(req.cwd, 'NOTE.md'), '# Note\n');
        },
        json: { summary: 'Done', filesTouched: ['NOTE.md'], questionsForUser: [] },
      },
      // 3. Chat turn
      {
        sessionId: 'c1',
        text: 'Hello from chat',
        onRun: async () => {
          chatStarted.resolve();
          await chatGate.promise;
        },
      },
      // 4. Incubation design
      {
        sessionId: 'i1',
        onRun: async () => {
          incStarted.resolve();
          await incGate.promise;
        },
        json: {
          designSpec: '# Design',
          summary: 'Demo design',
          questionsForUser: [],
        },
      },
    ],
    'claude-opus': [
      {
        sessionId: 'r1',
        json: {
          verdict: 'pass',
          score: 5,
          acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'NOTE.md' }],
          blockingIssues: [],
          nonBlockingNotes: [],
          questionsForUser: [],
        },
      },
    ],
  });

  const server = await startDaemon({
    dataDir: dir,
    port: 0,
    runner,
    probeChannels: false,
    workspace: new GitWorkspaceManager({
      worktreesRoot: join(dir, 'test-worktrees'),
      legacyWorktreesRoot: join(dir, 'worktrees'),
    }),
    execDiscover: async () => {
      discoverStarted.resolve();
      await discoverGate.promise;
      return { ok: true, stdout: '', stderr: '' };
    },
  });
  if (!server) throw new Error('lock unexpectedly held');
  servers.push(server);

  const rpcA = await connect(dir);
  const rpcB = await connect(dir);
  const status = await rpcA.call('daemon.status');
  expect(status.version).toBeTruthy();
  expect(status.features).toEqual(expect.arrayContaining(['browser-subprotocol', 'retire']));

  // 1. Another RPC in flight -> rejects with in_flight_rpc
  const inFlightDiscover = rpcB.call('models.discover', { channels: ['codex'], force: true });
  await discoverStarted.promise;
  expect(await rpcA.call('daemon.retire')).toEqual({
    retired: false,
    reasons: ['in_flight_rpc'],
  });
  discoverGate.resolve();
  await inFlightDiscover;

  // 2. Active run suspended on inbox waiter -> rejects with live_work + active_runs
  const repoDir = temp();
  writeFileSync(join(repoDir, 'README.md'), '# Test\n');
  const { project } = await registerProject(rpcA, {
    dir: repoDir,
    allowInit: true,
    allowedModels: ['claude-opus', 'gpt-codex'],
    mainModel: 'claude-opus',
  });
  const pendingInbox = Promise.withResolvers<string>();
  const offInbox = rpcA.onNotification((method, params) => {
    if (method === 'inbox.changed' && params.status === 'pending' && typeof params.id === 'string') {
      pendingInbox.resolve(params.id);
    }
  });
  const receipt = await rpcA.call('project.submitRequest', {
    projectId: project.id,
    requestId: 'retire-run-1',
    text: 'Create NOTE.md',
    fast: true,
    acceptance: ['NOTE.md exists'],
  });
  if (!receipt.accepted) throw new Error('expected accepted run');
  const itemId = await pendingInbox.promise;
  offInbox();
  expect(await rpcA.call('daemon.retire')).toEqual({
    retired: false,
    reasons: ['live_work', 'active_runs'],
  });
  await rpcA.call('inbox.answer', { itemId, answer: 'Yes' });
  await rpcA.waitForRun(receipt.runId);

  // 3. Active chat turn -> rejects with live_work
  const createdChat = await rpcA.call('chats.create', {
    title: 'Team chat',
    participants: ['gpt-codex'],
    mainModel: 'gpt-codex',
    strictNoToolsOnly: false,
  });
  if (!createdChat.ok) throw new Error(createdChat.message);
  const sendRes = await rpcA.call('chats.send', {
    threadId: createdChat.thread.id,
    requestId: 'retire-chat-1',
    text: 'Hi',
  });
  if (sendRes.status !== 'accepted') throw new Error('expected accepted chat');
  await chatStarted.promise;
  expect(await rpcA.call('daemon.retire')).toEqual({
    retired: false,
    reasons: ['live_work'],
  });
  chatGate.resolve();
  await rpcA.call('chats.waitTurn', { threadId: createdChat.thread.id, turnId: sendRes.turn.id });

  // 4. Active incubation -> rejects with live_work
  const incTarget = temp();
  const incCall = rpcB.call('chats.incubateToProject', {
    threadId: createdChat.thread.id,
    targetDir: incTarget,
    allowInit: true,
  });
  await incStarted.promise;
  const duringInc = await rpcA.call('daemon.retire');
  expect(duringInc.retired).toBe(false);
  if (duringInc.retired) throw new Error('unexpected retire');
  expect(duringInc.reasons).toEqual(expect.arrayContaining(['in_flight_rpc', 'live_work']));
  incGate.resolve();
  await incCall;

  // 5. Only retire itself is in flight -> atomically latches closing, rejects subsequent RPCs, and exits!
  const retirePromise = rpcA.call('daemon.retire');
  expect(await retirePromise).toEqual({ retired: true });
  await expect(rpcB.call('projects.list')).rejects.toBeInstanceOf(DaemonStopped);
  await server.close();
  expect(existsSync(join(dir, 'daemon.json'))).toBe(false);
});

it('rejects invalid RPC results in the serving daemon and at the client boundary', async () => {
  const dir = temp();
  await start(dir);
  const rpc = await connect(dir);
  const method = vi.spyOn(AppService.prototype, 'listProjects');
  try {
    // @ts-expect-error Deliberately violate the service contract at runtime.
    method.mockReturnValueOnce('incorrect');
    await expect(rpc.call('projects.list')).rejects.toMatchObject({ code: -32603 });
  } finally { method.mockRestore(); }
  const peer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(peer, 'listening');
  peer.on('connection', socket => socket.on('message', raw => {
    const { id } = JSON.parse(raw.toString());
    socket.send(JSON.stringify({ jsonrpc: '2.0', id, result: { accepted: true, projectId: 'p' } }));
  }));
  try {
    const address = peer.address();
    if (!address || typeof address === 'string') throw Error('Missing port');
    const client = await RpcClient.connect(address.port, '');
    try { await expect(client.call('project.resume', { projectId: 'p' })).rejects.toThrow(/Invalid result for project.resume/); }
    finally { client.close(); }
  } finally { await new Promise<void>(resolve => peer.close(() => resolve())); }
});

it('keeps a discussion running across disconnect, pushes inbox and phases, and replays the same result after restart', async () => {
  const dir = temp();
  const repo = temp();
  const runner = new FakeRunner({
    'gpt-codex': [
      { json: { proposal: 'Make note', risks: [], questionsForUser: [] } },
      { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      { json: { summary: 'Need answer', filesTouched: [], questionsForUser: ['Which note?'] } },
      { onRun: req => { writeFileSync(join(req.cwd, 'note'), 'ready'); },
        json: { summary: 'Done', filesTouched: ['note'], questionsForUser: [] } },
    ],
    'claude-opus': [
      { json: { draftPlan: 'Write a note', mergedQuestions: [] } },
      { json: { plan: 'Write a note', dissent: [], questionsForUser: [] } },
      { json: { requirements: [{ title: 'Note', detail: 'Write a note', kind: 'code', acceptance: ['note exists'], highRisk: false, targetFiles: [], relatedTests: [], constraints: [] }] } },
      { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Works' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
    ],
  });
  const server = await start(dir, runner);
  const sender = await connect(dir);
  const observer = await connect(dir);
  const seen = new Set<string>();
  const question = Promise.withResolvers<string>();
  observer.onNotification((method, params) => {
    seen.add(method);
    if (method === 'inbox.changed' && params.status === 'pending') question.resolve(String(params.id));
  });
  const added = await registerProject(sender, {
    dir: repo, allowInit: true, allowedModels: ['claude-opus', 'gpt-codex'], mainModel: 'claude-opus',
  });
  const input = { projectId: added.project.id, requestId: 'discussion-one', text: 'Write a note' };
  const [first, duplicate] = await Promise.all([
    sender.call('project.submitRequest', input),
    observer.call('project.submitRequest', input),
  ]);
  expect(first).toEqual(duplicate);
  if (!first.accepted) throw new Error('expected acceptance');
  sender.close();
  await expect(observer.call('project.submitRequest', { ...input, text: 'Different' })).rejects.toThrow(/conflict/i);
  const itemId = await question.promise;
  expect(await observer.call('runs.get', { runId: first.runId })).toMatchObject({ state: 'running' });
  await observer.call('inbox.answer', { itemId, answer: 'ready', autoResume: true });
  const reconnected = await connect(dir);
  await expect.poll(async () => (await reconnected.call('runs.get', { runId: first.runId }))?.state, { timeout: 10_000 }).toBe('finished');
  const state = await reconnected.call('runs.get', { runId: first.runId });
  expect(state).toMatchObject({ state: 'finished', result: { status: 'completed' } });
  for (const name of ['inbox.changed', 'requirement.updated', 'project.progress']) expect(seen.has(name)).toBe(true);
  expect(await reconnected.call('requirements.list', { projectId: input.projectId })).toHaveLength(1);
  expect(runner.calls).toHaveLength(8);
  await server.close();
  await start(dir);
  const next = await connect(dir);
  expect(await next.call('project.submitRequest', input)).toEqual(first);
  expect(await next.call('runs.get', { runId: first.runId })).toEqual(state);
});

it('two independent CLI launches share one owner and one recovery pass', async () => {
  const dir = temp();
  const cli = cliFor(dir, { timeout: 12_000 });
  const results = await Promise.all([cli('project', 'list'), cli('project', 'list')]);
  expect(results.every(r => r.stdout.includes('No projects'))).toBe(true);
  const rpc = await connect(dir);
  const status = await rpc.call('daemon.status');
  expect(status.pid).not.toBe(process.pid);
  const store = openStore(join(dir, 'ensem.db'));
  try { expect(store.listEvents().filter(e => e.type === 'daemon.recovered')).toHaveLength(1); }
  finally { store.close(); }
  expect(readEndpoint(dir).pid).toBe(status.pid);
  await expect(cli('resume')).rejects.toMatchObject({ code: 1 });
  await cli('project', 'add', temp(), '--allow-init');
  expect((await cli('project', 'list')).stdout).toContain('[active]');
  await cli('daemon', 'stop');
}, 20_000);

it.each(['missing', 'replaced'])('reaps CLI daemons after their data directory is %s', async kind => {
  const root = temp();
  const dir = join(root, 'data');
  const cli = cliFor(dir, { timeout: 12_000 });
  const launch = async () => {
    await cli('project', 'list');
    return readEndpoint(dir);
  };
  const original = await launch();
  const instances = [original];
  renameSync(dir, join(root, 'previous-data'));
  if (kind === 'replaced') {
    const replacement = await launch();
    expect(replacement.pid).not.toBe(original.pid);
    instances.push(replacement);
  }

  await processes.close();
  for (const { pid, port } of instances) {
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    await expect(RpcClient.connect(port, '')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  }
}, 20_000);

it('reaps a CLI daemon interrupted before it publishes an endpoint', async () => {
  const dir = temp();
  const preload = join(dir, 'slow-start.mjs');
  const started = join(dir, 'starting-pid');
  const daemonEntry = resolve(import.meta.dirname, 'main.ts');
  writeFileSync(preload, `import { writeFileSync } from 'node:fs';
    if (process.argv[1] === ${JSON.stringify(daemonEntry)}) {
      writeFileSync(${JSON.stringify(started)}, String(process.pid));
      await new Promise(resolve => setTimeout(resolve, 60_000));
    }`);
  const cli = cliFor(dir, { env: { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href }, timeout: 12_000 });
  const caller = cli('project', 'list');
  const result = caller.catch(error => error);
  await expect.poll(() => existsSync(started)).toBe(true);
  const pid = Number(readFileSync(started, 'utf8'));
  caller.child.kill('SIGKILL');
  expect((await result).signal).toBe('SIGKILL');
  expect(existsSync(join(dir, 'daemon.json'))).toBe(false);
  expect(process.kill(pid, 0)).toBe(true);
  await processes.close();
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
});

it('closes an allocated listener and releases ownership when chat recovery fails', async () => {
  const recovery = vi.spyOn(ChatEngine.prototype, 'recover').mockRejectedValueOnce(new Error('fixture recovery error'));
  const close = vi.spyOn(WebSocketServer.prototype, 'close');
  const dir = temp();
  try {
    await expect(start(dir)).rejects.toThrow('fixture recovery error');
    expect(close).toHaveBeenCalledOnce();
    expect(existsSync(join(dir, 'daemon.json'))).toBe(false);
    await start(dir);
    expect(existsSync(join(dir, 'daemon.json'))).toBe(true);
  } finally {
    close.mockRestore();
    recovery.mockRestore();
  }
});

it('keeps serving RPC while an external SQLite writer holds the application database', async () => {
  const dir = temp();
  await start(dir);
  const rpc = await connect(dir);
  const projectId = await addTestProject(rpc);
  using held = new DatabaseSync(join(dir, 'ensem.db'));
  held.exec('BEGIN IMMEDIATE');
  try {
    await expect(rpc.call('project.updateConfig', { projectId, patch: { callBudget: 99 } }, 750)).rejects.toThrow(/locked/i);
    await expect(rpc.call('daemon.status', {}, 750)).resolves.toMatchObject({ instanceId: rpc.instanceId });
  } finally {
    held.exec('ROLLBACK');
  }
  await expect(rpc.call('project.updateConfig', { projectId, patch: { callBudget: 99 } })).resolves.toMatchObject({ ok: true });
});

it('retries election when a contender leaves before publishing an endpoint', async () => {
  const dir = temp();
  const contender = acquireDaemonLock(dir)!;
  const options = { dataDir: dir, port: 0, runner: new FakeRunner({}), probeChannels: false };
  const pending = startOrJoinDaemon(options);
  contender.release();
  const owner = await pending;
  if (!owner) throw new Error('Startup reported ready without an owner');
  servers.push(owner);
  const rpc = await connect(dir);
  expect(await rpc.call('daemon.status')).toMatchObject({ instanceId: rpc.instanceId });
  expect(await startOrJoinDaemon(options)).toBeUndefined();
});

it('reports a killed daemon without consuming its recovery record and retires it on explicit stop', async () => {
  const dir = temp();
  const cli = cliFor(dir);
  const manage = (op: string) => cli('daemon', op);
  await expect(manage('status')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('not running') });
  expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
  const { child, ready, exit } = spawnTestDaemon(dir);
  try {
    await ready;
    const previous = readEndpoint(dir);
    const inode = statSync(join(dir, 'daemon.lock')).ino;
    child.kill('SIGKILL');
    await exit;
    await expect(manage('status')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('not running') });
    expect(readEndpoint(dir)).toEqual(previous);
    expect((await manage('stop')).stdout).toContain('not running');
    expect(existsSync(join(dir, 'daemon.json'))).toBe(false);
    expect(existsSync(join(dir, 'token'))).toBe(false);
    expect(statSync(join(dir, 'daemon.lock')).ino).toBe(inode);
    expect(() => acquireDaemonLock(dir, previous.instanceId)).toThrow(DaemonStopped);
    expect((await manage('stop')).stdout).toContain('not running');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
});

it.each(['uncaughtException', 'unhandledRejection'])('keeps a private redacted log after a post-handshake %s', async kind => {
  const dir = temp();
  const preload = join(dir, 'fault.mjs');
  const entry = resolve(import.meta.dirname, 'main.ts');
  const log = join(dir, 'daemon.log');
  writeFileSync(log, Buffer.alloc(1024 * 1024, ' '), { mode: 0o600 });
  writeFileSync(preload, `if (process.argv[1] === ${JSON.stringify(entry)}) {
    process.once('SIGUSR2', () => {
      console.warn('fixture warning %s', 'sk-zyxwvutsrqponmlk');
      const error = new Error('fixture-fault sk-zyxwvutsrqponmlk');
      ${kind === 'uncaughtException' ? 'throw error;' : 'void Promise.reject(error);'}
    });
  }`);
  const cli = cliFor(dir, {
    env: { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href },
  });
  await cli('project', 'list');
  const { pid } = readEndpoint(dir);
  const observer = await connect(dir);
  process.kill(pid, 'SIGUSR2');
  await expect.poll(() => observer.call('daemon.status').catch(e => e)).toBeInstanceOf(Disconnected);
  await expect(cli('daemon', 'status')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('not running') });
  const records = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(records).toContainEqual(expect.objectContaining({ event: kind, pid, detail: expect.stringContaining('fixture-fault [REDACTED]') }));
  expect(records).toContainEqual(expect.objectContaining({ event: 'console.warn', detail: 'fixture warning [REDACTED]' }));
  expect(readFileSync(log, 'utf8')).not.toContain('sk-zyxwvutsrqponmlk');
  expect(statSync(log).mode & 0o777).toBe(0o600);
  expect(statSync(log + '.1').size).toBe(1024 * 1024);
});

it('only replaces the matching crashed owner and publishes new credentials with the new endpoint', () => {
  const dir = temp();
  const endpoint = { instanceId: 'previous', port: 12345, pid: 123 };
  writeFileSync(join(dir, 'daemon.json'), JSON.stringify(endpoint));
  writeFileSync(join(dir, 'token'), 'old-token');
  expect(() => acquireDaemonLock(dir, 'retired')).toThrow(DaemonStopped);
  const attempt = acquireDaemonLock(dir, endpoint.instanceId)!;
  try {
    expect(readEndpoint(dir)).toEqual(endpoint);
    expect(readFileSync(join(dir, 'token'), 'utf8') === 'old-token').toBe(true);
  } finally { attempt.release(); }
  // A failed startup must leave the previous crash record available for another attempt.
  const next = acquireDaemonLock(dir, endpoint.instanceId)!;
  try {
    next.publish(12346);
    expect(readEndpoint(dir).instanceId).toBe(next.instanceId);
    expect(readFileSync(join(dir, 'token'), 'utf8').trim() === next.token).toBe(true);
  } finally { next.release(); }
  expect(() => acquireDaemonLock(dir, endpoint.instanceId)).toThrow(DaemonStopped);
});

it('continues after the submitting CLI exits and lets a new CLI wait or retry using the same ID', async () => {
  const dataDir = temp();
  const repo = temp();
  const runner = new FakeRunner({
    'gpt-codex': [
      { sessionId: 'writer', json: { summary: 'Question', filesTouched: [], questionsForUser: ['Which note?'] } },
      { onRun: req => { writeFileSync(join(req.cwd, 'note'), 'answer'); },
        json: { summary: 'Done', filesTouched: ['note'], questionsForUser: [] } },
    ],
    'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Done' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
  });
  await start(dataDir, runner);
  const cli = cliFor(dataDir, { timeout: 12_000 });
  await cli('project', 'add', repo, '--allow-init', '--models', 'claude-opus,gpt-codex');
  const rpc = await connect(dataDir);
  const pending = Promise.withResolvers<string>();
  rpc.onNotification((name, p) => {
    if (name === 'inbox.changed' && p.status === 'pending') pending.resolve(String(p.id));
  });
  const args = ['run', '--request-id', 'survives-terminal', '--fast', 'Make a note'];
  const submitter = cli(...args);
  const exit = submitter.catch(error => error);
  try {
    const itemId = await pending.promise;
    submitter.child.kill('SIGTERM');
    expect((await exit).signal).toBe('SIGTERM');
    expect(JSON.parse((await cli('runs', 'get', 'survives-terminal')).stdout).state).toBe('running');
    await expect(cli('run', '--fast', 'Competing task')).rejects.toMatchObject({ code: 2 });
    const waiting = cli('runs', 'wait', 'survives-terminal');
    let attachedOutput = '';
    waiting.child.stdout?.on('data', chunk => { attachedOutput += String(chunk); });
    await vi.waitFor(() => expect(attachedOutput).toContain('[run] id=survives-terminal'), { timeout: 4000 });
    await cli('inbox', '--answer', itemId, 'blue');
    const { stdout } = await waiting;
    expect(stdout).toContain('审阅中 · 已用 0:00 / 6:00');
    expect(stdout).toContain('All requirements merged');
    expect((await cli(...args)).stdout).toContain('All requirements merged');
    expect(runner.calls).toHaveLength(3);
  } finally {
    submitter.child.kill('SIGTERM');
    await exit;
  }
}, 20_000);

it.each(['stop', 'crash'] as const)('a waiting CLI handles daemon %s with the original run ID', async kind => {
  const dir = temp();
  const { child, ready, exit } = spawnTestDaemon(dir);
  const cli = cliFor(dir, { timeout: 12_000 });
  try {
    await ready;
    const observer = await connect(dir);
    const projectId = await addTestProject(observer);
    const question = Promise.withResolvers<void>();
    observer.onNotification((method, p) => {
      if (method === 'inbox.changed' && p.status === 'pending') question.resolve();
    });
    const runId = 'waiting-' + kind;
    const submitter = cli('run', '--fast', '--request-id', runId, 'Ask a question');
    const outcome = submitter.catch(error => error);
    try {
      await Promise.race([question.promise, outcome.then(() => { throw new Error('CLI exited before the question'); })]);
      const waiting = observer.waitForRun(runId).catch(error => error);
      expect(await observer.call('runs.get', { runId })).toMatchObject({ state: 'running' });
      if (kind === 'stop') await cli('daemon', 'stop');
      else child.kill('SIGKILL');
      await exit;
      const result = await outcome;
      expect(result.code).toBe(2);
      expect(result.stdout).toContain(runId);
      if (kind === 'stop') {
        expect(result.stdout).toContain('paused');
        await expect(cli('daemon', 'status')).rejects.toMatchObject({ code: 1 });
        expect(await waiting).toMatchObject({ state: 'finished', projectId, result: { status: 'paused' } });
      } else {
        expect(result.stderr).toContain('Run ' + runId + ' was interrupted');
        expect(await waiting).toBeInstanceOf(Disconnected);
        const owner = JSON.parse((await cli('daemon', 'status')).stdout);
        expect(owner.pid).not.toBe(child.pid);
      }
      const store = openStore(join(dir, 'ensem.db'));
      try {
        expect(store.listEvents().filter(e => e.type === 'daemon.recovered')).toHaveLength(kind === 'stop' ? 1 : 2);
        expect(store.listRequirements(projectId)).toHaveLength(1);
      } finally { store.close(); }
    } finally {
      if (submitter.child.exitCode === null && submitter.child.signalCode === null) submitter.child.kill('SIGTERM');
      await outcome;
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}, 20_000);

it('a delayed reconnect that missed the shutdown frame cannot revive a retired instance', async () => {
  const dir = temp();
  const server = await start(dir);
  const client = await connect(dir);
  const projectId = await addTestProject(client);
  const runId = 'delayed-reconnect';
  // Delay delivery of a transport failure until a different client has finished stopping the daemon.
  client.waitForRun = async () => {
    client.close();
    await stopExisting(dir);
    await server.close();
    throw new Disconnected();
  };
  const remote = createRemoteCli(client, dir);
  try {
    await expect(remote.app.resumeProject({ projectId, requestId: runId })).rejects.toThrow(runId);
    await expect(connectExisting(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    const store = openStore(join(dir, 'ensem.db'));
    try { expect(store.listEvents().filter(e => e.type === 'daemon.recovered')).toHaveLength(1); }
    finally { store.close(); }
  } finally {
    remote.close();
    await stopExisting(dir);
  }
});

it('rejects new admissions during shutdown while an earlier probe drains', async () => {
  const dir = temp();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = await startDaemon({
    dataDir: dir, port: 0, runner: new FakeRunner({}), probeChannels: true,
    workspace: new GitWorkspaceManager({ worktreesRoot: join(dir, 'test-worktrees') }),
    execProbe: async () => { entered.resolve(); await release.promise; return { ok: true, out: 'ready' }; },
  });
  if (!server) throw new Error('Expected a test daemon');
  servers.push(server);
  const rpc = await connect(dir);
  const admin = await connect(dir);
  const projectId = await addTestProject(rpc);
  const stopping = Promise.withResolvers<void>();
  rpc.onNotification(method => { if (method === 'daemon.stopping') stopping.resolve(); });
  const pending = rpc.call('project.resume', { projectId, requestId: 'in-probe' });
  try {
    await entered.promise;
    await admin.call('daemon.stop');
    await stopping.promise;
    await expect(rpc.call('project.resume', { projectId, requestId: 'too-late' })).rejects.toBeInstanceOf(DaemonStopped);
    expect(await rpc.call('runs.get', { runId: 'too-late' })).toBeNull();
  } finally { release.resolve(); }
  expect(await pending).toMatchObject({ accepted: false, result: { status: 'paused' } });
  await server.close();
  await expect(rpc.waitForRun('in-probe')).rejects.toThrow('in-probe');
});

it('correlates a terminal notification with the request ID while redacting its result', async () => {
  const dir = temp();
  await start(dir);
  const rpc = await connect(dir);
  const { project } = await registerProject(rpc, {
    dir: temp(), allowInit: true, name: 'Bearer fixture-project-name',
  });
  const runId = 'sk-' + 'fixture'.repeat(3);
  const update = Promise.withResolvers<Record<string, unknown>>();
  rpc.onNotification((method, params) => { if (method === 'run.updated') update.resolve(params); });
  await rpc.call('project.resume', { projectId: project.id, requestId: runId });
  const terminal = await update.promise;
  expect(terminal).toMatchObject({ runId, state: 'finished', result: { project: { name: 'Bearer [REDACTED]' } } });
  expect(await rpc.call('runs.get', { runId })).toEqual(terminal);
});

it.skipIf(!probeSeatbelt().ok)('reaps an active delivery gate after daemon death and removes its checkout on restart', async () => {
  const dir = temp();
  const repo = temp();
  const root = join(dir, 'test-worktrees');
  const { child, ready, exit } = spawnTestDaemon(dir);
  try {
    await ready;
    const rpc = await connect(dir);
    const { project } = await registerProject(rpc, {
      dir: repo, allowInit: true, checkCommand: 'echo $$ > gate.pid; exec sleep 20',
    });
    const head = () => exec('git', ['rev-parse', 'main'], { cwd: repo }).then(r => r.stdout.trim());
    const original = await head();
    // Give the delivery gate a candidate that has not already been integrated.
    const git = (...args: string[]) => exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@local',
      '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo });
    await git('switch', 'ensem/work');
    writeFileSync(join(repo, 'candidate.txt'), 'candidate for the delivery gate\n');
    await git('add', '--', 'candidate.txt');
    await git('commit', '-m', 'fixture: add deliverable change');
    await git('switch', 'main');
    const prep = await rpc.call('project.prepareDelivery', { projectId: project.id });
    if (prep.status !== 'ready') throw Error(prep.status);
    const pending = rpc.call('project.deliver', {
      projectId: project.id, targetBranch: 'main', expectedWorkSha: prep.workSha,
    }).catch(() => undefined);
    let pid = 0;
    await vi.waitFor(() => {
      const checkout = readdirSync(root).find(name => name.startsWith('delivery-'));
      pid = Number(readFileSync(join(root, checkout!, 'gate.pid'), 'utf8'));
      expect(pid).toBeGreaterThan(0);
    }, { timeout: 5000 });
    child.kill('SIGKILL');
    await exit;
    await pending;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 5000 });
    await start(dir);
    expect(readdirSync(root).filter(name => name.startsWith('delivery-'))).toEqual([]);
    expect((await exec('git', ['worktree', 'list'], { cwd: repo })).stdout.trim().split('\n')).toHaveLength(1);
    expect(await head()).toBe(original);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}, 15_000);

it('recovers a killed owner, preserves a live legacy claim and exposes the interrupted receipt', async () => {
  const dir = temp();
  const repo = temp();
  const { child, ready, exit } = spawnTestDaemon(dir);
  try {
    await ready;
    const rpc = await connect(dir);
    const { project } = await registerProject(rpc, {
      dir: repo, allowInit: true, allowedModels: ['claude-opus', 'gpt-codex'],
    });
    const waiting = Promise.withResolvers<void>();
    rpc.onNotification((name, p) => { if (name === 'inbox.changed' && p.status === 'pending') waiting.resolve(); });
    const input = { projectId: project.id, requestId: 'crash-case', text: 'Ask me', fast: true };
    const accepted = await rpc.call('project.submitRequest', input);
    await waiting.promise;
    const store = openStore(join(dir, 'ensem.db'));
    try {
      const waitingReq = store.listRequirements(project.id).find(r => r.delegationId === input.requestId);
      expect(waitingReq?.claimedBy).toContain(rpc.instanceId);
      store.insertRequirement({ id: 'legacy', projectId: project.id, title: 'Legacy worker', status: 'pending', ord: 2, merged: false });
      expect(store.claimRequirement('legacy', 'pid:' + process.pid + ':legacy')).toBe(true);
    } finally { store.close(); }
    child.kill('SIGKILL');
    await exit;
    await start(dir);
    const next = await connect(dir);
    expect(await next.call('runs.get', { runId: input.requestId })).toMatchObject({ state: 'interrupted' });
    await expect(cliFor(dir)('runs', 'wait', input.requestId)).rejects.toMatchObject({ code: 2 });
    expect(await next.call('project.submitRequest', input)).toEqual(accepted);
    const requirements = await next.call('requirements.list', { projectId: project.id });
    expect(requirements.find(r => r.id === 'legacy')?.status).toBe('running');
    const original = requirements.find(r => r.delegationId === input.requestId);
    expect(original?.phase).toBe('awaiting_user');
    expect(original?.claimedBy).toBeUndefined();
    expect(requirements).toHaveLength(2);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}, 15_000);

it('recovers retired daemon and pre-upgrade claims even when an unrelated process has their PID', async () => {
  const dir = temp();
  const pid = 98765432;
  const unknownPid = pid + 1;
  const path = join(dir, 'ensem.db');
  const store = openStore(path);
  try {
    store.insertProject({ id: 'p', dir, name: 'p', status: 'active', allowedModels: ['m'], mainModel: 'm', config: { callBudget: 5 } });
    for (const [ord, id] of ['retired', 'pre-upgrade', 'live-legacy', 'live-group', 'stale-group', 'unknown-group'].entries()) {
      store.insertRequirement({ id, projectId: 'p', title: id, ord, merged: false, status: 'pending' });
      const group = id.endsWith('-group');
      const ownerPid = id === 'unknown-group' ? unknownPid : pid;
      const owner = `pid:${ownerPid}:orch-${id}${group || id === 'retired' ? ':daemon:previous' : ''}`;
      expect(store.claimRequirement(id, owner)).toBe(true);
      if (group) expect(store.registerWorkspaceProcess(id, owner, ownerPid)).toBe(true);
      if (id === 'retired') expect(store.reserveProjectInvocation('p', owner, { state: 'dispatched' })).not.toBeNull();
    }
  } finally { store.close(); }
  const raw = new DatabaseSync(path);
  try {
    raw.prepare("UPDATE requirements SET claimed_at = 1 WHERE id = 'pre-upgrade'").run();
    raw.prepare("UPDATE workspace_processes SET registered_at = 1 WHERE requirement_id = 'stale-group'").run();
  } finally { raw.close(); }
  const denied = () => { throw Object.assign(new Error('Permission denied'), { code: 'EPERM' }); };
  const kill = process.kill.bind(process);
  const permission = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if ((Math.abs(target) === pid || Math.abs(target) === unknownPid) && signal === 0) denied();
    return kill(target, signal);
  });
  try {
    await start(dir, undefined, {
      processBirth: { bootTimeMs: denied, pidBirthMs: (target) => target === pid ? 86_400_000 : denied() },
    });
  } finally { permission.mockRestore(); }
  const observer = openStore(path);
  try {
    expect(observer.getRequirement('retired')?.status).toBe('pending');
    expect(observer.getRequirement('pre-upgrade')?.status).toBe('pending');
    expect(observer.getRequirement('live-legacy')?.status).toBe('running');
    expect(observer.getRequirement('live-group')?.status).toBe('running');
    expect(observer.getRequirement('stale-group')?.status).toBe('pending');
    expect(observer.getRequirement('unknown-group')?.status).toBe('running');
    expect(observer.listProjectCalls('p').map(call => call.verdict)).toEqual(['interrupted']);
  } finally { observer.close(); }
});

it('keeps a legacy claim when process birth time is inaccessible', () => {
  const pid = 98765432;
  const signalProcess = process.kill.bind(process);
  const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target === pid && signal === 0) throw Object.assign(new Error('process protected'), { code: 'EPERM' });
    return signalProcess(target, signal);
  });
  try {
    expect(isClaimOwnerAlive(`pid:${pid}:orch-legacy`, 1, undefined, () => {
      throw Object.assign(new Error('ps denied'), { code: 'EPERM' });
    })).toBe(true);
  } finally {
    kill.mockRestore();
  }
});

it('records a completed Git publication on startup exactly once and preserves other requirements', async () => {
  const dir = temp();
  const { child, ready, exit } = spawnTestDaemon(dir, 'withActiveClaim');
  try {
    await ready;
    const rpc = await connect(dir);
    const { project } = await registerProject(rpc, {
      dir: temp(), allowInit: true, allowedModels: ['claude-opus', 'gpt-codex'],
    });
    const receipt = await rpc.call('project.submitRequest', {
      projectId: project.id, requestId: 'publication-crash', text: 'Publish result', fast: true,
    });
    expect(receipt.accepted).toBe(true);
    expect(await exit).toEqual([null, 'SIGKILL']);

    const store = openStore(join(dir, 'ensem.db'));
    try {
      const [req] = store.listRequirements(project.id);
      expect(req).toMatchObject({ status: 'running', phase: 'publishing', merged: false });
      const commit = req!.criticApprovedCommit!;
      expect(commit).toBe(req!.approvedCommit);
      const git = async (...args: string[]) => (await exec('git', args, { cwd: project.dir })).stdout.trim();
      expect(await git('rev-parse', 'refs/ensem/approved/' + req!.id)).toBe(commit);
      const publishedHead = await git('rev-parse', 'ensem/work');
      expect(await git('show', 'ensem/work:result.txt')).toBe('published');

      const others = ['requeued', 'no-marker', 'wrong-marker', 'live-owner', 'awaiting-answer'];
      for (const [ord, id] of others.entries()) {
        store.insertRequirement({
          id, projectId: project.id, title: id, ord: ord + 2, status: 'pending', merged: false,
          approvedCommit: commit, criticApprovedCommit: commit,
        });
      }
      const legacyOwner = 'pid:' + process.pid + ':legacy-publication';
      expect(store.claimRequirement('live-owner', legacyOwner)).toBe(true);
      store.insertInboxItem({
        id: 'pending-question', projectId: project.id, requirementId: 'awaiting-answer',
        kind: 'question', from: 'gpt-codex', text: 'Continue?', status: 'pending',
      });
      for (const id of ['requeued', 'live-owner', 'awaiting-answer']) {
        await git('update-ref', 'refs/ensem/approved/' + id, commit);
      }
      await git('update-ref', 'refs/ensem/approved/wrong-marker', req!.approvedBase!);
      const calls = store.listProjectCalls(project.id);
      expect(calls).toHaveLength(2);

      const runner = new FakeRunner({});
      const first = await start(dir, runner);
      const observer = await connect(dir);
      expect(await observer.call('requirements.get', { requirementId: req!.id })).toMatchObject({
        status: 'done', phase: 'done', merged: true, phasePayload: {},
      });
      expect(store.getRequirement(req!.id)?.claimedBy).toBeUndefined();
      expect(store.getRequirement('requeued')?.status).toBe('done');
      expect(store.getRequirement('no-marker')?.status).toBe('pending');
      expect(store.getRequirement('wrong-marker')?.status).toBe('pending');
      expect(store.getRequirement('live-owner')?.claimedBy).toBe(legacyOwner);
      expect(store.getRequirement('awaiting-answer')?.merged).toBe(false);
      expect(store.getInboxItem('pending-question')?.status).toBe('pending');
      await first.close();
      await start(dir, runner);
      expect(store.getRequirement(req!.id)?.status).toBe('done');
      expect(store.listEvents().filter(event => event.type === 'daemon.recovered').map(event => event.payload))
        .toEqual([{ requeued: 0, reconciled: 0, published: 0 }, { requeued: 0, reconciled: 0, published: 2 },
          { requeued: 0, reconciled: 0, published: 0 }]);
      expect(store.listProjectCalls(project.id)).toEqual(calls);
      expect(runner.calls).toHaveLength(0);
      expect(await git('rev-parse', 'ensem/work')).toBe(publishedHead);
    } finally { store.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}, 15_000);

it('persists the default-off keep-awake switch through the CLI and daemon restarts', async () => {
  const dir = temp();
  const first = await start(dir);
  const command = cliFor(dir);
  const cli = (...args: string[]) => command('daemon', 'keep-awake', ...args);
  expect((await cli()).stdout.trim()).toBe('off');
  await expect(cli('yes')).rejects.toMatchObject({ code: 1 });
  expect((await cli('on')).stdout.trim()).toBe('on');
  const rpc = await connect(dir);
  expect(await rpc.call('daemon.keepAwake')).toEqual({ enabled: true });
  await first.close();
  const next = await start(dir);
  expect((await cli()).stdout.trim()).toBe('on');
  expect((await cli('off')).stdout.trim()).toBe('off');
  await next.close();
  await start(dir);
  expect((await cli()).stdout.trim()).toBe('off');
});

it('keeps awake only while enabled and working, including after an inbox reply', async () => {
  const dir = temp();
  const firstWriter = Promise.withResolvers<void>();
  const secondWriter = Promise.withResolvers<void>();
  const nextRunWriter = Promise.withResolvers<void>();
  const ask = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const releaseNext = Promise.withResolvers<void>();
  const children: ChildProcess[] = [];
  const runner = new FakeRunner({
    'gpt-codex': [
      { onRun: async () => { firstWriter.resolve(); await ask.promise; },
        json: { summary: 'Waiting', filesTouched: [], questionsForUser: ['Continue?'] } },
      { onRun: async () => { secondWriter.resolve(); await finish.promise; },
        json: { summary: 'Finished', filesTouched: [], questionsForUser: [] } },
      { onRun: async () => { nextRunWriter.resolve(); await releaseNext.promise; },
        json: { summary: 'Interrupted', filesTouched: [], questionsForUser: [] } },
    ],
    'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
  });
  try {
    const server = await startDaemon({
      dataDir: dir, port: 0, runner, probeChannels: false,
      workspace: new GitWorkspaceManager({ worktreesRoot: join(dir, 'test-worktrees') }),
      startCaffeinate: () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
        children.push(child);
        return child;
      },
    });
    if (!server) throw new Error('Expected a test daemon');
    servers.push(server);
    const rpc = await connect(dir);
    expect(await rpc.call('daemon.keepAwake')).toEqual({ enabled: false });
    const projectId = await addTestProject(rpc);
    const question = Promise.withResolvers<string>();
    rpc.onNotification((method, params) => {
      if (method === 'inbox.changed' && params.status === 'pending') question.resolve(String(params.id));
    });
    const receipt = await rpc.call('project.submitRequest', {
      projectId, requestId: 'keep-awake-run', text: 'Ask an operator', fast: true,
    });
    if (!receipt.accepted) throw new Error('Expected a run');
    await firstWriter.promise;
    expect(children).toHaveLength(0);
    expect(await rpc.call('daemon.keepAwake', { enabled: true })).toEqual({ enabled: true });
    expect(children).toHaveLength(1);
    ask.resolve();
    const itemId = await question.promise;
    await expect.poll(() => children[0]?.signalCode).toBe('SIGTERM');
    await rpc.call('inbox.answer', { itemId, answer: 'yes' });
    await secondWriter.promise;
    expect(children).toHaveLength(2);
    await rpc.call('daemon.keepAwake', { enabled: false });
    await expect.poll(() => children[1]?.signalCode).toBe('SIGTERM');
    await rpc.call('daemon.keepAwake', { enabled: true });
    await expect.poll(() => children.length).toBe(3);
    finish.resolve();
    expect(await rpc.waitForRun(receipt.runId)).toMatchObject({ state: 'finished', result: { status: 'completed' } });
    await expect.poll(() => children[2]?.signalCode).toBe('SIGTERM');

    const next = await rpc.call('project.submitRequest', {
      projectId, requestId: 'keep-awake-stop', text: 'Run until shutdown', fast: true,
    });
    expect(next.accepted).toBe(true);
    await nextRunWriter.promise;
    expect(children).toHaveLength(4);
    const stopping = server.close();
    releaseNext.resolve();
    await stopping;
    expect(children[3]?.signalCode).toBe('SIGTERM');
  } finally {
    ask.resolve();
    finish.resolve();
    releaseNext.resolve();
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }));
  }
}, 15_000);

it.each([
  { method: 'project.resume', crashAfter: 'prepareProjectResume', options: {} },
  { method: 'project.submitRequest', crashAfter: 'enqueueFastRequirement', options: { text: 'Fast work', fast: true } },
  { method: 'project.submitRequest', crashAfter: 'claimNewDelegation', options: { text: 'Discuss work' } },
] as const)('persists admission with $crashAfter before the RPC receipt is returned', async ({ method, crashAfter, options }) => {
  const dir = temp();
  const { child, ready, exit } = spawnTestDaemon(dir, crashAfter);
  try {
    await ready;
    const rpc = await connect(dir);
    const projectId = await addTestProject(rpc);
    const otherId = await addTestProject(rpc);
    const requestId = 'killed-before-reply';
    const input = { projectId, requestId, ...options };
    await expect(rpc.call(method, input)).rejects.toBeInstanceOf(Disconnected);
    expect(await exit).toEqual([null, 'SIGKILL']);

    const runner = new FakeRunner({});
    await start(dir, runner);
    const next = await connect(dir);
    expect(await next.call('projects.get', { projectId })).toMatchObject({ status: 'active' });
    const interrupted = { state: 'interrupted', projectId, runId: requestId };
    expect(await next.call('runs.get', { runId: requestId })).toEqual(interrupted);
    await next.call('projects.activate', { projectId: otherId });
    expect(await next.call(method, input)).toEqual({ accepted: true, projectId, runId: requestId });
    await expect(next.call(method, { ...input, strictCritic: true })).rejects.toThrow(/conflict/i);
    expect(await next.call('runs.get', { runId: requestId })).toEqual(interrupted);
    expect(await next.call('projects.get', { projectId: otherId })).toMatchObject({ status: 'active' });
    expect(runner.calls).toHaveLength(0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}, 15_000);

it('rolls back resume and leaves the request ID reusable when the admission cannot be saved', async () => {
  const dir = temp();
  await start(dir);
  const rpc = await connect(dir);
  const projectId = await addTestProject(rpc);
  const otherId = await addTestProject(rpc);
  const requestId = 'retry-admission';
  const input = { projectId, requestId };
  expect(await rpc.call('project.resume', { ...input, projectId: 'missing' }))
    .toEqual({ accepted: false, result: { status: 'no_project' } });
  expect(await rpc.call('runs.get', { runId: requestId })).toBeNull();
  const db = new DatabaseSync(join(dir, 'ensem.db'));
  try {
    db.exec(`CREATE TRIGGER fail_admission BEFORE INSERT ON events WHEN NEW.type = 'rpc.started'
      BEGIN SELECT RAISE(ABORT, 'fixture admission failure'); END`);
    await expect(rpc.call('project.resume', input)).rejects.toThrow(/fixture admission failure/);
    expect(await rpc.call('runs.get', { runId: requestId })).toBeNull();
    expect(await rpc.call('projects.get', { projectId: otherId })).toMatchObject({ status: 'active' });
    db.exec('DROP TRIGGER fail_admission');
    expect(await rpc.call('project.resume', input)).toMatchObject({ accepted: true, runId: requestId });
    expect(await rpc.waitForRun(requestId)).toMatchObject({ state: 'finished', result: { status: 'idle' } });
  } finally { db.close(); }
});

it('activating another project cancels the previous run and maps its terminal exit to paused', async () => {
  const dataDir = temp();
  const runner = new FakeRunner({
    'gpt-codex': [{ json: { summary: 'Need input', filesTouched: [], questionsForUser: ['Proceed?'] } }],
  });
  await start(dataDir, runner);
  const first = await connect(dataDir);
  const second = await connect(dataDir);
  const add = (dir: string) => registerProject(first, {
    dir, allowInit: true, allowedModels: ['claude-opus', 'gpt-codex'],
  });
  const a = (await add(temp())).project;
  const b = (await add(temp())).project;
  await first.call('projects.activate', { nameOrId: a.id });
  const waiting = Promise.withResolvers<void>();
  second.onNotification((name, p) => { if (name === 'inbox.changed' && p.status === 'pending') waiting.resolve(); });
  const receipt = await first.call('project.submitRequest', {
    projectId: a.id, requestId: 'pause-on-switch', text: 'A question', fast: true,
  });
  if (!receipt.accepted) throw new Error('expected acceptance');
  await waiting.promise;
  await second.call('projects.activate', { projectId: b.id });
  expect(await first.waitForRun(receipt.runId)).toMatchObject({ state: 'finished', result: { status: 'paused' } });
  expect(await second.call('projects.get', { projectId: a.id })).toMatchObject({ status: 'paused' });
  expect(runner.calls).toHaveLength(1);
});

it('cancels the active gate process when a second RPC client activates another project', async () => {
  const dir = temp();
  const repo = temp();
  writeFileSync(join(repo, 'gate.cjs'),
    "require('node:fs').writeFileSync('gate.pid', String(process.pid)); setInterval(() => {}, 1000);\n");
  const writerDir = Promise.withResolvers<string>();
  const runner = new FakeRunner({
    'gpt-codex': [{ onRun: req => { writerDir.resolve(req.cwd); writeFileSync(join(req.cwd, 'note'), 'work'); },
      json: { summary: 'Ready', filesTouched: ['note'], questionsForUser: [] } }],
  });
  await start(dir, runner);
  const submitter = await connect(dir);
  const switcher = await connect(dir);
  const b = await registerProject(switcher, { dir: temp(), allowInit: true });
  const a = await registerProject(submitter, {
    dir: repo, allowInit: true, allowedModels: ['claude-opus', 'gpt-codex'], checkCommand: 'node gate.cjs',
  });
  const receipt = await submitter.call('project.submitRequest', {
    projectId: a.project.id, requestId: 'gate-in-flight', text: 'Write note', fast: true,
  });
  if (!receipt.accepted) throw new Error('expected acceptance');
  const marker = join(await writerDir.promise, 'gate.pid');
  await expect.poll(() => {
    try { return Number(readFileSync(marker, 'utf8')); } catch { return 0; }
  }, { timeout: 4000 }).toBeGreaterThan(1);
  const pid = Number(readFileSync(marker, 'utf8'));
  await switcher.call('projects.activate', { projectId: b.project.id });
  expect(await submitter.waitForRun(receipt.runId)).toMatchObject({ state: 'finished', result: { status: 'paused' } });
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  expect(runner.calls).toHaveLength(1);
}, 10_000);

it.each(['draft', 'writer'] as const)('recovers a rate-limited writer through inbox %s on the same requirement', async recovery => {
  const dataDir = temp();
  const repo = temp();
  const runner = new FakeRunner({
    'gpt-codex': [{
      error: 'rate_limited',
      retryAfterMs: 60_000,
      onRun: req => writeFileSync(join(req.cwd, 'draft.txt'), 'original draft\n'),
    }],
    'gemini-pro': [{
      onRun: req => {
        expect(req.resumeSessionId).toBeUndefined();
        expect(readFileSync(join(req.cwd, 'draft.txt'), 'utf8')).toBe('original draft\n');
        writeFileSync(join(req.cwd, 'ready.txt'), 'replacement writer\n');
      },
      json: { summary: 'Ready', filesTouched: ['draft.txt', 'ready.txt'], questionsForUser: [] },
    }],
    'claude-opus': [{
      onRun: req => {
        expect(req.sandbox).toBe('read-only');
        expect(req.prompt).toContain('original draft');
        expect(readFileSync(join(req.cwd, 'ready.txt'), 'utf8')).toBe(
          recovery === 'draft' ? 'manual draft\n' : 'replacement writer\n',
        );
      },
      json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Ready' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] },
    }],
  });
  const server = await start(dataDir, runner);
  const rpc = await connect(dataDir);
  const { project } = await registerProject(rpc, {
    dir: repo,
    allowInit: true,
    allowedModels: ['gpt-codex', 'gemini-pro', 'claude-opus'],
    callBudget: recovery === 'draft' ? 2 : 3,
    checkCommand: 'test -s draft.txt && test -s ready.txt',
  });
  const projectId = project.id;
  const reviewers = recovery === 'draft'
    ? ['gpt-codex', 'claude-opus']
    : ['gpt-codex', 'gemini-pro', 'claude-opus'];
  const receipt = await rpc.call('project.submitRequest', {
    projectId, requestId: 'limited-writer', text: 'Recover the draft', fast: true,
    modelPlan: { writers: ['gpt-codex'], reviewers },
  });
  if (!receipt.accepted) throw new Error('expected acceptance');
  expect(await rpc.waitForRun(receipt.runId)).toMatchObject({
    state: 'finished', result: { status: 'waiting_inbox' },
  });
  const pending = await rpc.call('inbox.list', { projectId, status: 'pending' });
  if (!pending.ok) throw new Error(pending.reason);
  expect(pending.items).toHaveLength(1);
  const itemId = pending.items[0]!.id;
  const requirementId = pending.items[0]!.requirementId!;
  expect(runner.calls).toHaveLength(1);
  const writerDir = runner.calls[0]!.cwd;
  const cli = cliFor(dataDir);

  if (recovery === 'draft') {
    writeFileSync(join(writerDir, 'ready.txt'), 'manual draft\n');
    await expect(cli('inbox', '--submit-draft', itemId)).resolves.toHaveProperty(
      'stdout', expect.stringContaining('ensem resume'),
    );
  } else {
    await expect(cli('inbox', '--assign-writer', itemId, 'deepseek-flash'))
      .rejects.toMatchObject({ code: 1 });
    expect(await rpc.call('inbox.get', { itemId })).toMatchObject({ status: 'pending' });
    await expect(cli('inbox', '--assign-writer', itemId, 'gemini-pro')).resolves.toHaveProperty(
      'stdout', expect.stringContaining('ensem resume'),
    );
    expect(await rpc.call('requirements.get', { requirementId })).toMatchObject({
      modelPlan: { writers: ['gemini-pro', 'gpt-codex'], reviewers },
    });
  }

  expect(await rpc.call('inbox.get', { itemId })).toMatchObject({
    status: 'answered', consumedAt: expect.any(Number),
  });
  expect(await rpc.call('requirements.get', { requirementId })).toMatchObject({ status: 'pending' });
  expect(runner.calls).toHaveLength(1);
  await expect(cli('inbox', '--submit-draft', itemId)).rejects.toMatchObject({ code: 1 });

  await server.close();
  await start(dataDir, runner);
  const peer = await connect(dataDir);
  const resumed = await peer.call('project.resume', { projectId, requestId: 'recover-writer' });
  if (!resumed.accepted) throw new Error('expected recovery acceptance');
  expect(await peer.waitForRun(resumed.runId)).toMatchObject({
    state: 'finished', result: { status: 'completed' },
  });
  const roles = recovery === 'draft' ? ['writer', 'reviewer'] : ['writer', 'writer', 'reviewer'];
  const calls = await peer.call('requirements.calls', { requirementId });
  expect(calls).toMatchObject({ ok: true, requirement: { id: requirementId, status: 'done', merged: true } });
  if (!calls.ok) throw new Error(calls.reason);
  expect(calls.calls.map(call => call.role)).toEqual(roles);
  expect(calls.calls[0]?.attempts?.[0]?.outcome).toBe('rate_limited');
  expect(runner.calls.map(call => call.profile.id)).toEqual(
    recovery === 'draft' ? ['gpt-codex', 'claude-opus'] : ['gpt-codex', 'gemini-pro', 'claude-opus'],
  );
  expect(runner.calls.every(call => call.cwd === writerDir)).toBe(true);
  expect(await peer.call('reports.get', { projectId, requirementId })).toMatchObject({
    ok: true, entries: [{ report: { totalCalls: roles.length, outcomes: { rate_limited: 1 } } }],
  });
  const { stdout } = await exec('git', ['show', 'ensem/work:ready.txt'], { cwd: repo });
  expect(stdout).toBe(recovery === 'draft' ? 'manual draft\n' : 'replacement writer\n');
}, 15_000);

it('keeps a submitted draft with its owner after gate and review rejections, and still enforces budget', async () => {
  const dataDir = temp();
  const runner = new FakeRunner({
    'gpt-codex': [{
      error: 'rate_limited',
      onRun: req => writeFileSync(join(req.cwd, 'draft.txt'), 'unfinished'),
    }],
    'claude-opus': [
      { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'Add the remaining detail' }], blockingIssues: ['Add the remaining detail'], nonBlockingNotes: [], questionsForUser: [] } },
      { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Now complete' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
    ],
  });
  await start(dataDir, runner);
  const rpc = await connect(dataDir);
  const { project } = await registerProject(rpc, {
    dir: temp(), allowInit: true, allowedModels: ['gpt-codex', 'claude-opus'],
    checkCommand: 'test -s ready.txt', callBudget: 2,
  });
  const projectId = project.id;
  async function finish(receipt: RunReceipt) {
    if (!receipt.accepted) throw new Error('expected run acceptance');
    return rpc.waitForRun(receipt.runId);
  }
  async function pendingItem() {
    const inbox = await rpc.call('inbox.list', { projectId, status: 'pending' });
    if (!inbox.ok || inbox.items.length !== 1) throw new Error('expected one pending inbox item');
    return inbox.items[0]!;
  }
  async function submitDraft(itemId: string, requestId: string) {
    expect(await rpc.call('inbox.recover', { projectId, itemId, action: { kind: 'submit_draft' } })).toMatchObject({ ok: true });
    return finish(await rpc.call('project.resume', { projectId, requestId }));
  }

  expect(await finish(await rpc.call('project.submitRequest', {
    projectId, requestId: 'draft-needs-changes', text: 'Finish the draft', fast: true,
    modelPlan: { writers: ['gpt-codex'], reviewers: ['claude-opus'] },
  }))).toMatchObject({ state: 'finished', result: { status: 'waiting_inbox' } });
  const originalItem = await pendingItem();
  const requirementId = originalItem.requirementId!;
  const writerDir = runner.calls[0]!.cwd;

  expect(await submitDraft(originalItem.id, 'draft-fails-gate')).toMatchObject({ state: 'finished', result: { status: 'waiting_inbox' } });
  expect(runner.calls).toHaveLength(1);
  const failedGate = await pendingItem();
  expect(failedGate).toMatchObject({ requirementId, text: expect.stringContaining('未通过') });

  writeFileSync(join(writerDir, 'ready.txt'), 'gate is ready');
  expect(await submitDraft(failedGate.id, 'draft-fails-review')).toMatchObject({ state: 'finished', result: { status: 'waiting_inbox' } });
  expect(runner.calls).toHaveLength(2);
  const rejected = await pendingItem();
  expect(rejected).toMatchObject({ requirementId, text: expect.stringContaining('Add the remaining detail') });
  expect(await rpc.call('reports.get', { projectId, requirementId })).toMatchObject({
    ok: true, entries: [{ requirement: { status: 'blocked', merged: false },
      report: { totalCalls: 2, byModel: [{ modelId: 'gpt-codex', quality: [] }, { modelId: 'claude-opus', quality: [] }] } }],
  });

  writeFileSync(join(writerDir, 'draft.txt'), 'completed by the user');
  expect(await submitDraft(rejected.id, 'draft-hits-budget')).toMatchObject({ state: 'finished', result: { status: 'waiting_inbox' } });
  expect(runner.calls).toHaveLength(2);
  const budget = await pendingItem();
  expect(budget.reason).toBe('budget');
  expect(await rpc.call('inbox.recover', {
    projectId, itemId: budget.id, action: { kind: 'submit_draft' },
  })).toMatchObject({ ok: false, reason: 'not_recoverable' });
  expect(await rpc.call('inbox.get', { itemId: budget.id })).toMatchObject({ status: 'pending' });

  expect(await rpc.call('inbox.answer', { itemId: budget.id, answer: '+1' })).toMatchObject({ ok: true });
  expect(await finish(await rpc.call('project.resume', { projectId, requestId: 'draft-approved' })))
    .toMatchObject({ state: 'finished', result: { status: 'completed' } });
  expect(runner.calls.map(call => call.profile.id)).toEqual(['gpt-codex', 'claude-opus', 'claude-opus']);
  const { stdout } = await exec('git', ['show', 'ensem/work:draft.txt'], { cwd: project.dir });
  expect(stdout).toBe('completed by the user');
}, 15_000);

it('requires explicit worktree approval and stops a submitted draft changed during review', async () => {
  const dataDir = temp();
  const outside = join(temp(), 'reference.txt');
  writeFileSync(outside, 'test reference');
  const runner = new FakeRunner({
    'gpt-codex': [{
      error: 'rate_limited',
      onRun: req => writeFileSync(join(req.cwd, 'draft.txt'), 'ready'),
    }],
    'claude-opus': [
      {
        onRun: req => writeFileSync(join(req.cwd, 'draft.txt'), 'edited during review'),
        json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Previous candidate looked good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] },
      },
      { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Checked the actual candidate' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
    ],
  });
  await start(dataDir, runner);
  const rpc = await connect(dataDir);
  const { project } = await registerProject(rpc, {
    dir: temp(), allowInit: true, allowedModels: ['gpt-codex', 'claude-opus'],
    checkCommand: 'test -s draft.txt',
  });
  const projectId = project.id;
  const initial = await rpc.call('project.submitRequest', {
    projectId, requestId: 'draft-with-approval', text: 'Validate draft', fast: true,
    modelPlan: { writers: ['gpt-codex'], reviewers: ['claude-opus'] },
  });
  if (!initial.accepted) throw new Error('expected initial acceptance');
  expect(await rpc.waitForRun(initial.runId)).toMatchObject({ result: { status: 'waiting_inbox' } });
  async function pendingItem() {
    const inbox = await rpc.call('inbox.list', { projectId, status: 'pending' });
    if (!inbox.ok) throw new Error(inbox.reason);
    return inbox.items[0];
  }
  const item = await pendingItem();
  if (!item?.requirementId) throw new Error('expected a writer escalation');
  const worktree = runner.calls[0]!.cwd;
  const link = join(worktree, 'reference.link');
  symlinkSync(outside, link);
  const action = { kind: 'submit_draft' } as const;
  expect(await rpc.call('inbox.recover', { projectId, itemId: item.id, action })).toMatchObject({ ok: true });
  const firstReview = await rpc.call('project.resume', { projectId, requestId: 'wait-for-escape-approval' });
  if (!firstReview.accepted) throw new Error('expected draft recovery acceptance');
  await expect.poll(async () => (await pendingItem())?.kind).toBe('approval');
  const approval = (await pendingItem())!;
  expect(await rpc.call('inbox.recover', { projectId, itemId: approval.id, action }))
    .toMatchObject({ ok: false, reason: 'not_recoverable' });
  expect(runner.calls).toHaveLength(1);
  expect(await rpc.call('inbox.answer', { itemId: approval.id, answer: 'yes' })).toMatchObject({ ok: true });
  expect(await rpc.waitForRun(firstReview.runId)).toMatchObject({ result: { status: 'waiting_inbox' } });
  expect(await rpc.call('requirements.get', { requirementId: item.requirementId }))
    .toMatchObject({ status: 'blocked', merged: false });
  const draftChanged = (await pendingItem())!;
  expect(draftChanged).toMatchObject({ requirementId: item.requirementId, kind: 'escalation' });
  expect(readFileSync(join(worktree, 'draft.txt'), 'utf8')).toBe('edited during review');
  await expect(exec('git', ['show', 'ensem/work:draft.txt'], { cwd: project.dir })).rejects.toMatchObject({ code: 128 });

  rmSync(link);
  expect(await rpc.call('inbox.recover', { projectId, itemId: draftChanged.id, action })).toMatchObject({ ok: true });
  const secondReview = await rpc.call('project.resume', { projectId, requestId: 'review-current-draft' });
  if (!secondReview.accepted) throw new Error('expected second draft recovery acceptance');
  expect(await rpc.waitForRun(secondReview.runId)).toMatchObject({ result: { status: 'completed' } });
  expect(runner.calls.map(call => call.profile.id)).toEqual(['gpt-codex', 'claude-opus', 'claude-opus']);
  const { stdout } = await exec('git', ['show', 'ensem/work:draft.txt'], { cwd: project.dir });
  expect(stdout).toBe('edited during review');
}, 15_000);

it('returns a resumable receipt for an offline budget answer and delivers the approved result', async () => {
  const dataDir = temp();
  const runner = new FakeRunner({
    'gpt-codex': [{ onRun: req => { writeFileSync(join(req.cwd, 'result.txt'), 'done'); },
      json: { summary: 'Done', filesTouched: ['result.txt'], questionsForUser: [] } }],
    'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Done' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
  });
  await start(dataDir, runner);
  const rpc = await connect(dataDir);
  const { project } = await registerProject(rpc, {
    dir: temp(), allowInit: true, allowedModels: ['claude-opus', 'gpt-codex'], callBudget: 1,
  });
  const projectId = project.id;
  const receipt = await rpc.call('project.submitRequest', {
    projectId, requestId: 'budgeted-run', text: 'Create result', fast: true,
  });
  if (!receipt.accepted) throw new Error('expected acceptance');
  expect(await rpc.waitForRun(receipt.runId)).toMatchObject({ state: 'finished', result: { status: 'waiting_inbox' } });
  const pending = await rpc.call('inbox.list', { projectId, status: 'pending' });
  if (!pending.ok) throw new Error(pending.reason);
  const itemId = pending.items[0]!.id;
  const reply = { itemId, answer: '+5', autoResume: true };
  const answer = await rpc.call('inbox.answer', reply);
  if (!answer.ok || !answer.resumed?.accepted) throw new Error('expected background resume');
  expect(await rpc.waitForRun(answer.resumed.runId)).toMatchObject({ state: 'finished', result: { status: 'completed' } });
  expect(await rpc.call('inbox.answer', reply)).toMatchObject({ ok: false, reason: 'already_answered' });
  expect(await rpc.call('projects.get', { projectId })).toMatchObject({ config: { callBudget: 6 } });
  expect(await rpc.call('reports.get', { projectId })).toMatchObject({ ok: true, entries: [{ requirement: { merged: true } }] });
  const prep = await rpc.call('project.prepareDelivery', { projectId });
  if (prep.status !== 'ready') throw new Error(prep.status);
  expect(await rpc.call('project.deliver', { projectId, targetBranch: prep.targetBranch, expectedWorkSha: prep.workSha }))
    .toMatchObject({ status: 'delivered' });
  expect(readFileSync(join(project.dir, 'result.txt'), 'utf8')).toBe('done');
});

it('streams chats.* WebSocket notifications and recovers interrupted chat turns and transcripts on daemon restart', async () => {
  const dataDir = temp();
  const runner1 = new FakeRunner({
    'gemini-pro': [{ sessionId: 'gp-ws-1', text: 'Gemini live reply' }],
    'claude-opus': [{ sessionId: 'co-ws-1', text: 'Claude live synthesis' }],
  });
  const server1 = await start(dataDir, runner1);
  const rpc1 = await connect(dataDir);
  const pushedMessages: Array<{ sender: string; text: string }> = [];
  const pushedChatUpdates: string[] = [];
  rpc1.onNotification((method, params) => {
    if (method === 'message.added') {
      const m = params.message as { sender: string; text: string };
      pushedMessages.push({ sender: m.sender, text: m.text });
    }
    if (method === 'chat.updated') {
      pushedChatUpdates.push(String(params.status));
    }
  });

  const created = await rpc1.call('chats.create', {
    title: 'Daemon Roundtable',
    participants: ['claude-opus', 'gemini-pro'],
    mainModel: 'claude-opus',
  });
  if (!created.ok) throw new Error(created.message);
  const threadId = created.thread.id;

  const remote = createRemoteCli(await connect(dataDir), dataDir);
  const streamedViaRemote: string[] = [];
  try {
    const out = await remote.app.chats!.send({
      threadId,
      requestId: 'ws-turn-1',
      text: 'Hello over WebSocket',
      onMessage: (m) => streamedViaRemote.push(`${m.sender}:${m.text}`),
    });
    expect(out.status).toBe('completed');
  } finally {
    remote.close();
  }

  expect(streamedViaRemote).toEqual([
    'gemini-pro:Gemini live reply',
    'claude-opus:Claude live synthesis',
  ]);
  expect(pushedMessages.map((m) => m.sender)).toEqual([
    'user',
    'gemini-pro',
    'claude-opus',
  ]);
  expect(pushedChatUpdates.length).toBeGreaterThan(0);

  const transcriptPath = join(dataDir, 'chats', threadId, 'transcript.md');
  expect(existsSync(transcriptPath)).toBe(true);

  await server1.close();
  servers.splice(servers.indexOf(server1), 1);

  // Seed a crashed mid-roundtable turn (slot 0 committed, slot 1 pending, dead owner) + delete transcript.md
  const seededStore = openStore(join(dataDir, 'ensem.db'));
  let crashedTurnId = '';
  try {
    const claimed = seededStore.claimChatTurn(threadId, {
      requestId: 'ws-turn-crash',
      text: 'Recover after crash',
      queue: ['gemini-pro', 'claude-opus'],
      ownerId: 'pid:99999999:orch-dead',
    });
    if (claimed.status !== 'created') throw new Error('expected seeded turn');
    crashedTurnId = claimed.turn.id;
    const slot0 = seededStore.commitChatTurnSlot({
      turnId: crashedTurnId,
      expectedNextIndex: 0,
      expectedOwnerId: 'pid:99999999:orch-dead',
      memberId: 'gemini-pro',
      sessionId: 'gp-ws-1',
      message: { sender: 'gemini-pro', text: 'Pre-crash Gemini reply' },
    });
    expect(slot0.committed).toBe(true);
  } finally {
    seededStore.close();
  }
  rmSync(transcriptPath, { force: true });

  // Start second daemon: must NOT re-call gemini-pro, must finish claude-opus slot 1, and rebuild transcript.md!
  const runner2 = new FakeRunner({
    'claude-opus': [
      { sessionId: 'co-ws-1', text: 'Post-restart Claude synthesis' },
      { error: 'failed', text: 'Immediate WS slot failure' },
      { error: 'failed', text: 'Immediate WS slot failure' },
    ],
  });
  await start(dataDir, runner2);
  const rpc2 = await connect(dataDir);
  const recovered = await rpc2.call('chats.waitTurn', { threadId, turnId: crashedTurnId });
  expect(recovered?.status).toBe('completed');
  expect(runner2.calls.map((c) => c.profile.id)).toEqual(['claude-opus']);
  expect(existsSync(transcriptPath)).toBe(true);
  const rebuilt = readFileSync(transcriptPath, 'utf8');
  expect(rebuilt).toContain('Pre-crash Gemini reply');
  expect(rebuilt).toContain('Post-restart Claude synthesis');

  const remote2 = createRemoteCli(await connect(dataDir), dataDir);
  try {
    const replayStream: string[] = [];
    const replayed = await remote2.app.chats!.send({
      threadId,
      requestId: 'ws-turn-1',
      text: 'Hello over WebSocket',
      onMessage: (m) => replayStream.push(`${m.sender}:${m.text}`),
    });
    expect(replayed.status).toBe('completed');
    expect(replayStream).toEqual([
      'gemini-pro:Gemini live reply',
      'claude-opus:Claude live synthesis',
    ]);

    const fastFailed = await remote2.app.chats!.send({
      threadId,
      requestId: 'ws-turn-fast-fail',
      text: '@claude-opus trigger fast ws failure',
    });
    expect(fastFailed).toMatchObject({
      status: 'failed',
      error: 'Immediate WS slot failure',
    });
  } finally {
    remote2.close();
  }
}, 15_000);
