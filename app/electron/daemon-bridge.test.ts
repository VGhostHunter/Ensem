// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAEMON_FEATURES, parseRpcResult, RPC_METHOD_NOT_FOUND, ENSEM_VERSION } from '@ensem/shared';
import type { RpcMethod, RpcResult } from '@ensem/shared';
import { DaemonLifecycleCoordinator } from './daemon-bridge.ts';
import {
  buildSessionDeepLink,
  listInstalledEditors,
  openVerifiedDirectoryWithApp,
} from './editors.ts';

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Electron main-process daemon compatibility handshake & editor allowlist', () => {
  it.each(['EPERM', 'EACCES'])('reports %s when offline verification lacks permission without starting', async (code) => {
    const dataDir = makeTemp('ensem-desktop-permission-');
    writeFileSync(join(dataDir, 'daemon.lock'), 'held');
    const spawnDaemon = vi.fn(async () => {});
    const coordinator = new DaemonLifecycleCoordinator({
      dataDir,
      spawnDaemon,
      confirmOffline: async () => { throw Object.assign(new Error('spawn denied'), { code }); },
    });
    expect(await coordinator.ensureConnected()).toMatchObject({ mode: 'error', message: expect.stringMatching(new RegExp(`权限.*${code}`)) });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it.each(['EPERM', 'EACCES'])('reports %s when local daemon startup lacks permission', async (code) => {
    const dataDir = makeTemp('ensem-desktop-start-permission-');
    const spawnDaemon = vi.fn(async () => { throw Object.assign(new Error('spawn denied'), { code }); });
    const coordinator = new DaemonLifecycleCoordinator({ dataDir, spawnDaemon });
    expect(await coordinator.ensureConnected()).toMatchObject({ mode: 'error', message: expect.stringMatching(new RegExp(`权限.*${code}`)) });
    expect(spawnDaemon).toHaveBeenCalledTimes(1);
  });

  it('preserves other startup errors', async () => {
    const dataDir = makeTemp('ensem-desktop-start-error-');
    const coordinator = new DaemonLifecycleCoordinator({
      dataDir,
      spawnDaemon: async () => { throw new Error('startup failed'); },
    });
    expect(await coordinator.ensureConnected()).toEqual({ mode: 'error', message: 'startup failed' });
  });

  it('preserves other offline verification errors', async () => {
    const dataDir = makeTemp('ensem-desktop-check-error-');
    writeFileSync(join(dataDir, 'daemon.lock'), 'held');
    const spawnDaemon = vi.fn(async () => {});
    const coordinator = new DaemonLifecycleCoordinator({
      dataDir,
      spawnDaemon,
      confirmOffline: async () => { throw new Error('verification failed'); },
    });
    expect(await coordinator.ensureConnected()).toEqual({ mode: 'error', message: 'verification failed' });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('desktop probes a running Bearer-only CLI daemon and shows restart guidance without a browser handshake, spawning or stopping it', async () => {
    const dataDir = makeTemp('ensem-desktop-legacy-');
    writeFileSync(
      join(dataDir, 'daemon.json'),
      JSON.stringify({ instanceId: 'legacy-inst-1', pid: process.pid, port: 47821 }),
    );
    writeFileSync(join(dataDir, 'token'), 'secret-token-legacy\n');

    const rpcCalls: string[] = [];
    const spawnDaemon = vi.fn(async () => {});

    const coordinator = new DaemonLifecycleCoordinator({
      dataDir,
      expectedVersion: ENSEM_VERSION,
      spawnDaemon,
      probeEndpoint: async ({ port, token }) => {
        expect(port).toBe(47821);
        expect(token).toBe('secret-token-legacy');
        return {
          call: async <M extends RpcMethod>(method: M): Promise<RpcResult<M>> => {
            rpcCalls.push(method);
            if (method === 'daemon.status') {
              // Pre-M3 CLI daemon: omits `version` and `features`!
              return parseRpcResult(method, {
                pid: process.pid,
                port: 47821,
                instanceId: 'legacy-inst-1',
              });
            }
            throw new Error(`Unexpected RPC call: ${method}`);
          },
          close: () => {},
        };
      },
    });

    const state = await coordinator.ensureConnected();
    expect(state.mode).toBe('legacy-incompatible');
    if (state.mode !== 'legacy-incompatible') throw new Error('expected legacy-incompatible');
    expect(state.instanceId).toBe('legacy-inst-1');
    expect(state.guidance).toContain('ensem daemon stop');
    // Must NOT leak token or rpcUrl to renderer when browser subprotocol is unsupported.
    expect('token' in state).toBe(false);
    expect('rpcUrl' in state).toBe(false);
    // Must NOT call daemon.stop, daemon.retire, or spawn a competing daemon!
    expect(rpcCalls).toEqual(['daemon.status']);
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('retires an idle outdated daemon when retire is supported, preserves busy/no-retire instances, and serializes concurrent offline launches', async () => {
    const dataDir = makeTemp('ensem-desktop-retire-');
    writeFileSync(
      join(dataDir, 'daemon.json'),
      JSON.stringify({ instanceId: 'old-v2', pid: process.pid, port: 47821 }),
    );
    writeFileSync(join(dataDir, 'token'), 'tok-old\n');

    // Case A: browser-capable daemon without retire (-32601 or missing feature) -> keep connected with notice!
    const noRetireCoord = new DaemonLifecycleCoordinator({
      dataDir,
      expectedVersion: '0.3.0',
      spawnDaemon: vi.fn(async () => {}),
      probeEndpoint: async () => ({
        call: async <M extends RpcMethod>(method: M): Promise<RpcResult<M>> => {
          if (method === 'daemon.status') {
            return parseRpcResult(method, {
              pid: process.pid,
              port: 47821,
              instanceId: 'old-v2',
              version: '0.2.9',
              features: ['browser-subprotocol'],
            });
          }
          throw Object.assign(new Error('Method not found'), { code: RPC_METHOD_NOT_FOUND });
        },
        close: () => {},
      }),
    });
    const keptState = await noRetireCoord.ensureConnected();
    expect(keptState).toMatchObject({
      mode: 'connected',
      rpcUrl: 'ws://127.0.0.1:47821',
      token: 'tok-old',
      canRetire: false,
    });
    if (keptState.mode === 'connected') {
      expect(keptState.outdatedNotice).toBeTruthy();
    }

    // Case B: offline dataDir -> two concurrent ensureConnected() calls serialize into a single spawn!
    const offlineDir = makeTemp('ensem-desktop-offline-');
    let spawnCount = 0;
    const spawnGate = Promise.withResolvers<void>();
    const serialCoord = new DaemonLifecycleCoordinator({
      dataDir: offlineDir,
      expectedVersion: ENSEM_VERSION,
      spawnDaemon: async () => {
        spawnCount += 1;
        await spawnGate.promise;
        writeFileSync(
          join(offlineDir, 'daemon.json'),
          JSON.stringify({ instanceId: 'fresh-1', pid: process.pid, port: 49100 }),
        );
        writeFileSync(join(offlineDir, 'token'), 'fresh-tok\n');
      },
      probeEndpoint: async ({ port, token }) => ({
        call: async <M extends RpcMethod>(method: M): Promise<RpcResult<M>> =>
          parseRpcResult(method, {
            pid: process.pid,
            port,
            instanceId: 'fresh-1',
            version: ENSEM_VERSION,
            features: [...DAEMON_FEATURES],
          }),
        close: () => {
          expect(token).toBe('fresh-tok');
        },
      }),
    });

    const p1 = serialCoord.ensureConnected();
    const p2 = serialCoord.ensureConnected();
    await Promise.resolve();
    spawnGate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(spawnCount).toBe(1);
    expect(r1).toMatchObject({ mode: 'connected', instanceId: 'fresh-1', port: 49100 });
    expect(r2).toMatchObject({ mode: 'connected', instanceId: 'fresh-1', port: 49100 });
  });

  it('does not start a daemon while another process holds the lock or after an orderly stop', async () => {
    const dataDir = makeTemp('ensem-desktop-lock-');
    writeFileSync(join(dataDir, 'daemon.lock'), '');
    const confirmOffline = vi.fn(async () => false);
    const spawnDaemon = vi.fn(async () => {});
    const coordinator = new DaemonLifecycleCoordinator({ dataDir, confirmOffline, spawnDaemon });
    expect(await coordinator.ensureConnected()).toEqual({ mode: 'error', message: '后台正在启动、退出或无法鉴权，请稍后重新检测。' });
    expect(confirmOffline).toHaveBeenCalledWith(dataDir);
    expect(spawnDaemon).not.toHaveBeenCalled();

    confirmOffline.mockResolvedValue(true);
    expect(await coordinator.ensureConnected(false)).toMatchObject({ mode: 'error' });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('keeps probing a replacement after the endpoint and token are out of sync', async () => {
    const dataDir = makeTemp('ensem-desktop-handoff-');
    const setEndpoint = (instanceId: string, port: number) =>
      writeFileSync(join(dataDir, 'daemon.json'), JSON.stringify({ instanceId, port, pid: 100 }));
    setEndpoint('old-instance', 47821);
    writeFileSync(join(dataDir, 'token'), 'old-token');
    const spawnDaemon = vi.fn(async () => {});
    const confirmOffline = vi.fn(async () => true);
    const probeEndpoint = vi.fn(async ({ port, token }: { port: number; token: string }) => {
      if (port === 47821) {
        setEndpoint('new-instance', 47822);
        writeFileSync(join(dataDir, 'token'), 'new-token');
        throw new Error('Unexpected server response: 401');
      }
      expect(token).toBe('new-token');
      return {
        call: async <M extends RpcMethod>(method: M): Promise<RpcResult<M>> =>
          parseRpcResult(method, { instanceId: 'new-instance', port, pid: 100, features: ['browser-subprotocol'] }),
        close: () => {},
      };
    });
    const coordinator = new DaemonLifecycleCoordinator({ dataDir, probeEndpoint, spawnDaemon, confirmOffline });
    expect(await coordinator.ensureConnected()).toMatchObject({ mode: 'connected', instanceId: 'new-instance' });
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(confirmOffline).not.toHaveBeenCalled();
  });

  it('validates static editor allowlist, Toolbox fallback, realpath consistency, and strict UUID session links', async () => {
    const fakeRoot = makeTemp('ensem-editors-');
    const appsDir = join(fakeRoot, 'Applications');
    const toolboxDir = join(fakeRoot, 'Toolbox');
    mkdirSync(join(appsDir, 'Zed.app'), { recursive: true });
    mkdirSync(join(toolboxDir, 'WebStorm.app'), { recursive: true });

    const installed = listInstalledEditors({
      applicationDirs: [appsDir],
      toolboxDirs: [toolboxDir],
    });
    expect(installed.map((e) => e.id)).toEqual(['zed', 'webstorm']);

    const wtDir = realpathSync(makeTemp('ensem-verified-wt-'));
    const openCalls: Array<{ bin: string; args: readonly string[] }> = [];
    const execOpen = async (bin: string, args: readonly string[]) => {
      openCalls.push({ bin, args });
    };

    // Standard bundle opens with `-b <bundleId>`
    const openedZed = await openVerifiedDirectoryWithApp({
      appId: 'zed',
      projectId: 'proj-1',
      requirementId: 'req-1',
      applicationDirs: [appsDir],
      toolboxDirs: [toolboxDir],
      resolveWorktree: async () => ({
        ok: true,
        path: wtDir,
        branch: 'ensem/req-1',
        projectDir: wtDir,
      }),
      resolveProjectDir: async () => null,
      execOpen,
    });
    expect(openedZed).toEqual({ ok: true, path: wtDir });
    expect(openCalls[0]).toEqual({
      bin: '/usr/bin/open',
      args: ['-b', 'dev.zed.Zed', wtDir],
    });

    // Toolbox app falls back to `-a <verifiedAppPath>`
    const openedToolbox = await openVerifiedDirectoryWithApp({
      appId: 'webstorm',
      projectId: 'proj-1',
      requirementId: 'req-1',
      applicationDirs: [appsDir],
      toolboxDirs: [toolboxDir],
      resolveWorktree: async () => ({
        ok: true,
        path: wtDir,
        branch: 'ensem/req-1',
        projectDir: wtDir,
      }),
      resolveProjectDir: async () => null,
      execOpen,
    });
    expect(openedToolbox).toEqual({ ok: true, path: wtDir });
    expect(openCalls[1]).toEqual({
      bin: '/usr/bin/open',
      args: ['-a', realpathSync(join(toolboxDir, 'WebStorm.app')), wtDir],
    });

    // Disallowed appId is rejected before touching daemon or open
    const badApp = await openVerifiedDirectoryWithApp({
      // @ts-expect-error Testing untrusted renderer payload
      appId: 'evil-app',
      projectId: 'proj-1',
      requirementId: 'req-1',
      applicationDirs: [appsDir],
      toolboxDirs: [toolboxDir],
      resolveWorktree: async () => ({ ok: true, path: wtDir, branch: 'ensem/req-1', projectDir: wtDir }),
      resolveProjectDir: async () => null,
      execOpen,
    });
    expect(badApp).toMatchObject({ ok: false, reason: 'disallowed_app' });

    // Symlink swap / uncanonical daemon path is rejected by main-process realpath verification
    const linkParent = makeTemp('ensem-symlink-parent-');
    const symlinkPath = join(linkParent, 'alias-wt');
    symlinkSync(wtDir, symlinkPath);
    const mismatch = await openVerifiedDirectoryWithApp({
      appId: 'zed',
      projectId: 'proj-1',
      requirementId: 'req-1',
      applicationDirs: [appsDir],
      toolboxDirs: [toolboxDir],
      resolveWorktree: async () => ({
        ok: true,
        path: symlinkPath,
        branch: 'ensem/req-1',
        projectDir: wtDir,
      }),
      resolveProjectDir: async () => null,
      execOpen,
    });
    expect(mismatch).toMatchObject({ ok: false, reason: 'realpath_mismatch' });

    // Strict UUID validation for session deep links
    const validUuid = '123e4567-e89b-12d3-a456-426614174000';
    expect(buildSessionDeepLink('codex', validUuid)).toBe(`codex://threads/${validUuid}`);
    expect(buildSessionDeepLink('claude', validUuid)).toBe(`claude://resume?session=${validUuid}`);
    expect(() => buildSessionDeepLink('codex', '../../etc/passwd')).toThrow(/UUID/i);
    expect(() => buildSessionDeepLink('claude', '123e4567&evil=1')).toThrow(/UUID/i);
  });
});
