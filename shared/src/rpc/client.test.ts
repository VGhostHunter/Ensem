import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  createRpcClient,
  createSingleFlightRefresh,
  DAEMON_STOPPING,
  DaemonStopped,
  parseRpcNotification,
  RPC_DAEMON_STOPPING,
} from '../index.ts';

function collectProductionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectProductionFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('shared RPC client & schemas', () => {
  it('createRpcClient correlates responses to calls by id', async () => {
    const sent: Array<{ id: number; method: string; params: unknown }> = [];
    const client = createRpcClient((raw) => {
      sent.push(JSON.parse(raw) as { id: number; method: string; params: unknown });
    });

    const pStatus = client.call('daemon.status');
    const pPause = client.call('project.pause', { projectId: 'p1' });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.method).toBe('daemon.status');
    expect(sent[1]?.method).toBe('project.pause');
    expect(sent[0]?.id).not.toBe(sent[1]?.id);

    // Deliver responses in reverse order to prove correlation by id rather than FIFO.
    expect(
      client.receive(JSON.stringify({ jsonrpc: '2.0', id: sent[1]!.id, result: true })),
    ).toBe(true);
    expect(
      client.receive(
        JSON.stringify({
          jsonrpc: '2.0',
          id: sent[0]!.id,
          result: { pid: 42, port: 47821, instanceId: 'inst-1' },
        }),
      ),
    ).toBe(true);

    await expect(pPause).resolves.toBe(true);
    await expect(pStatus).resolves.toEqual({ pid: 42, port: 47821, instanceId: 'inst-1' });
  });

  it('createRpcClient maps RPC errors, stopping codes, invalid JSON, and transport failure', async () => {
    const sent: Array<{ id: number }> = [];
    const client = createRpcClient((raw) => {
      sent.push(JSON.parse(raw) as { id: number });
    });

    const pErr = client.call('project.pause');
    client.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: sent[0]!.id,
        error: { code: -32601, message: 'Method not found' },
      }),
    );
    await expect(pErr).rejects.toMatchObject({ message: 'Method not found', code: -32601 });

    expect(client.stopping).toBe(false);
    const pStopping = client.call('project.pause');
    client.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: sent[1]!.id,
        error: { code: RPC_DAEMON_STOPPING, message: 'Daemon is stopping' },
      }),
    );
    await expect(pStopping).rejects.toBeInstanceOf(DaemonStopped);
    expect(client.stopping).toBe(true);

    expect(client.receive('{broken-json')).toBe(false);

    const pPending = client.call('daemon.status');
    const boom = new Error('socket closed');
    client.fail(boom);
    await expect(pPending).rejects.toBe(boom);
    await expect(client.call('daemon.status')).rejects.toBe(boom);
  });

  it('createRpcClient delivers pushed events and unsubscribes', () => {
    const client = createRpcClient(() => {});
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const off = client.onNotification((method, params) => {
      events.push({ method, params });
    });

    client.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'projects.changed',
        params: { reason: 'activated', projectId: 'proj-1' },
      }),
    );
    expect(events).toEqual([
      { method: 'projects.changed', params: { reason: 'activated', projectId: 'proj-1' } },
    ]);

    const parsed = parseRpcNotification(events[0]!.method, events[0]!.params);
    expect(parsed).toEqual({
      known: true,
      method: 'projects.changed',
      params: { reason: 'activated', projectId: 'proj-1' },
    });

    off();
    client.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        method: DAEMON_STOPPING,
        params: { instanceId: 'inst-1' },
      }),
    );
    expect(events).toHaveLength(1);
    expect(client.stopping).toBe(true);
  });

  it('single-flight scope refresh coalesces invalidations arriving during initial load without overwriting fresher state', async () => {
    const snapshots = [
      [{ id: 'p1', status: 'paused' }],
      [{ id: 'p1', status: 'active' }],
    ];
    let callCount = 0;
    const resolvers: Array<() => void> = [];
    const applied: Array<Array<{ id: string; status: string }>> = [];

    const refresher = createSingleFlightRefresh(async () => {
      const idx = callCount++;
      const gate = Promise.withResolvers<void>();
      resolvers.push(gate.resolve);
      await gate.promise;
      applied.push(snapshots[idx] ?? snapshots.at(-1)!);
    });

    const first = refresher.trigger();
    // Multiple invalidation notifications arrive while the initial load is still in flight.
    const second = refresher.trigger();
    const third = refresher.trigger();
    expect(callCount).toBe(1);

    // Finish initial load -> automatically schedules exactly one follow-up fetch for the dirty state.
    resolvers[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(callCount).toBe(2);
    expect(applied).toEqual([[{ id: 'p1', status: 'paused' }]]);

    resolvers[1]!();
    await Promise.all([first, second, third]);
    expect(callCount).toBe(2);
    expect(applied).toEqual([
      [{ id: 'p1', status: 'paused' }],
      [{ id: 'p1', status: 'active' }],
    ]);
  });

  it('keeps @ensem/shared production files 100% free of node:* imports', () => {
    const sharedSrc = dirname(dirname(fileURLToPath(import.meta.url)));
    const prodFiles = collectProductionFiles(sharedSrc);
    expect(prodFiles.length).toBeGreaterThan(0);
    const offenders = prodFiles.filter((file) => /\bfrom\s+['"]node:/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('aborts a stale refresh on scope change and delivers the next snapshot without overlap', async () => {
    const pending = Promise.withResolvers<void>();
    const applied: number[] = [];
    let passes = 0;
    const refresher = createSingleFlightRefresh(async (signal) => {
      const pass = ++passes;
      if (pass === 1) await pending.promise;
      if (!signal.aborted) applied.push(pass);
    });

    const initial = refresher.trigger();
    refresher.cancel();
    const replacement = refresher.trigger();
    expect(passes).toBe(1);
    pending.resolve();
    await Promise.all([initial, replacement]);
    expect(applied).toEqual([2]);
  });

  it('retries a failed snapshot when it was invalidated during the fetch', async () => {
    const pending = Promise.withResolvers<void>();
    const fetch = vi.fn(() => Promise.resolve()).mockImplementationOnce(() => pending.promise);
    const refresher = createSingleFlightRefresh(fetch);
    const initial = refresher.trigger();
    void refresher.trigger();
    pending.reject(new Error('First snapshot failed'));
    await initial;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('createRpcClient times out unanswered calls and cleans up timers', async () => {
    vi.useFakeTimers();
    try {
      const client = createRpcClient(() => {});
      const pending = client.call('daemon.status', {}, 250);
      const assertion = expect(pending).rejects.toThrow('Daemon request timed out: daemon.status');
      await vi.advanceTimersByTimeAsync(250);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});
