import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CriticReportSchema, ReviewVerdictSchema } from '@ensem/shared';
import type { ModelProfile } from '@ensem/shared';
import { agyAdapter } from './channels/agy.ts';
import { claudeAdapter } from './channels/claude.ts';
import { codexAdapter } from './channels/codex.ts';
import { dshAdapter } from './channels/dsh.ts';
import { defaultProfiles } from '../models/registry.ts';
import { FakeRunner } from './fake.ts';
import { splitStreamLines, SubprocessRunner } from './runner.ts';
import { StreamRedactionBuffer } from './stream-buffer.ts';
import { waitForProcessGroupExit } from './workspace-process.ts';
import type { ChannelAdapter, ChannelCapabilities, RunRequest } from './runner.ts';

const READ_ONLY_TEST_CAPS: ChannelCapabilities = {
  write: false,
  resume: true,
  structuredOutput: 'native',
  usage: 'none',
  interrupt: 'process_group',
  chat: { sandbox: 'read-only-tools', readScope: 'unverified' },
};

const WRITABLE_TEST_CAPS: ChannelCapabilities = {
  ...READ_ONLY_TEST_CAPS,
  write: true,
};

const PROFILES: Record<'claude' | 'codex' | 'agy' | 'dsh', ModelProfile> = {
  claude: {
    id: 'claude-opus',
    channel: 'claude',
    model: 'claude-opus-4-6',
    strengths: ['design', 'review'],
    costTier: 3,
    speedTier: 2,
  },
  codex: {
    id: 'gpt-codex',
    channel: 'codex',
    model: 'gpt-5.3-codex',
    strengths: ['code'],
    costTier: 2,
    speedTier: 2,
  },
  agy: {
    id: 'gemini-pro',
    channel: 'agy',
    model: 'gemini-2.5-pro-high',
    strengths: ['long-context'],
    costTier: 1,
    speedTier: 2,
  },
  dsh: {
    id: 'deepseek-flash',
    channel: 'dsh',
    model: 'deepseek/deepseek-flash',
    strengths: ['chore'],
    costTier: 1,
    speedTier: 3,
  },
};

function baseReq(profile: ModelProfile, overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    profile,
    prompt: 'Say hello',
    cwd: '/tmp',
    timeoutMs: 5_000,
    sandbox: 'read-only',
    ...overrides,
  };
}

describe('SubprocessRunner & ChannelAdapters (T1.3)', () => {
  it.each([
    [dshAdapter, { type: 'status', phase: 'step_end', step: 3, timestamp: 1 }, { type: 'status', phase: 'step_end', step: 3, timestamp: 2 }],
    [codexAdapter, { type: 'item.started', item: { id: 'i1', type: 'command_execution', status: 'in_progress' } }, { type: 'item.started', item: { id: 'i1', type: 'command_execution', status: 'in_progress' }, timestamp: 2 }],
    [agyAdapter, { event: 'step_update', step_update: { tool_call: { id: 't1', status: 'running' } } }, { event: 'step_update', step_update: { tool_call: { id: 't1', status: 'running' } }, timestamp: 2 }],
    [claudeAdapter, { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read' }] }, timestamp: 1 }, { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read' }] }, timestamp: 2 }],
  ])('recognizes stable structured activity independently of timestamps', (adapter, first, duplicate) => {
    const extract = adapter.extractProgressKeys!;
    expect(extract(JSON.stringify(first))).toHaveLength(1);
    expect(extract(JSON.stringify(duplicate))).toEqual(extract(JSON.stringify(first)));
  });

  it('recognizes distinct tool states and ignores status heartbeats without identity', () => {
    const started = { type: 'item.started', item: { id: 'a', status: 'in_progress' } };
    const completed = { type: 'item.completed', item: { id: 'a', status: 'completed' } };
    expect(codexAdapter.extractProgressKeys!(JSON.stringify(started))).not.toEqual(codexAdapter.extractProgressKeys!(JSON.stringify(completed)));
    expect(dshAdapter.extractProgressKeys!(JSON.stringify({ type: 'status', phase: 'step_end', timestamp: 1 }))).toEqual([]);
    expect(dshAdapter.extractProgressKeys!(JSON.stringify({ type: 'status', phase: 'step_end', task: { id: 'task-1' } }))).toHaveLength(1);
    expect(agyAdapter.extractProgressKeys!(JSON.stringify({ event: 'step_update', step_update: { tool_call_id: 't1', status: 'completed' } }))).toHaveLength(1);
  });

  it('publishes split tool events while running and flushes recent progress on close', async () => {
    const progress = vi.fn();
    const runner = new SubprocessRunner({ dsh: {
      ...dshAdapter,
      build: () => ({ cmd: process.execPath, args: ['-e', `
        process.stdout.write('{"type":"status","phase":"step_');
        setTimeout(() => process.stdout.write('end","step":1}\\n'), 40);
        setTimeout(() => console.log(JSON.stringify({type:'status',phase:'step_end',step:2})), 160);
        setTimeout(() => console.log(JSON.stringify({type:'final',text:'done'})), 800);
      `] }),
    } });
    let finished = false;
    const pending = runner.run(baseReq(PROFILES.dsh, {
      timeoutMs: 2000,
      reserveInvocation: () => ({ progress, finish: () => { finished = true; } }),
    }));
    expect(progress).toHaveBeenCalledWith({ extensions: 0, deadlineAt: expect.any(Number), firstOutputAt: null });
    await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(expect.objectContaining({ firstProgressAt: expect.any(Number) })), { timeout: 1000 });
    expect(finished).toBe(false);
    const first = progress.mock.calls.find(([activity]) => activity.firstProgressAt !== undefined)![0];
    expect(first.firstOutputAt).toBeLessThan(first.firstProgressAt);
    await vi.waitFor(() => expect(progress.mock.lastCall![0].lastProgressAt).toBeGreaterThan(first.lastProgressAt), { timeout: 1000 });
    expect(finished).toBe(false);
    await pending;
    const last = progress.mock.lastCall![0];
    expect(last.lastProgressAt).toBeGreaterThan(first.lastProgressAt);
    const callCount = progress.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(progress).toHaveBeenCalledTimes(callCount);
  });

  it('passes only bounded redacted stderr to the lease on timeout', async () => {
    const finish = vi.fn();
    const runner = new SubprocessRunner({ dsh: {
      ...dshAdapter,
      build: () => ({ cmd: process.execPath, args: ['-e', `
        console.log('private model output');
        console.error('API_KEY=example_test_value_123 ' + 'x'.repeat(5000));
        setTimeout(() => {}, 2000);
      `] }),
    } });
    await runner.run(baseReq(PROFILES.dsh, { timeoutMs: 200, reserveInvocation: () => ({ progress: () => {}, finish }) }));
    const [outcome, diagnostic] = finish.mock.lastCall!;
    expect(outcome).toBe('timeout');
    expect(diagnostic).toContain('API_KEY=');
    expect(diagnostic).not.toContain('example_test_value_123');
    expect(diagnostic).not.toContain('private model output');
    expect(diagnostic.length).toBeLessThanOrEqual(2048);
  });
  it('distinguishes confirmed process-group exit from an unconfirmed group', async () => {
    const kill = vi.spyOn(process, 'kill');
    try {
      kill.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
      expect(await waitForProcessGroupExit(12345, 0)).toBe(false);
      kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
      expect(await waitForProcessGroupExit(12345, 0)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });
  it('renews an invocation from structured progress without an onChunk listener', async () => {
    const progress = vi.fn();
    const finish = vi.fn();
    const reserveInvocation = vi.fn(() => ({ progress, finish, renewalPolicy: {
      initialSeconds: 0.2, extensionSeconds: 0.15, maxSeconds: 0.6,
    } }));
    const runner = new SubprocessRunner({ dsh: {
      ...dshAdapter,
      build: () => ({ cmd: process.execPath, args: ['-e', `
        setTimeout(() => console.log(JSON.stringify({type:'text',text:'progress'})), 130);
        setTimeout(() => console.log(JSON.stringify({type:'final',text:'done'})), 270);
      `] }),
    } });
    const result = await runner.run(baseReq(PROFILES.dsh, { reserveInvocation }));
    expect(result).toMatchObject({ ok: true, text: 'done', invocations: 1 });
    expect(reserveInvocation).toHaveBeenCalledWith({ modelId: PROFILES.dsh.id, actualModel: PROFILES.dsh.model, channel: 'dsh' });
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ extensions: 1, firstProgressAt: expect.any(Number), lastProgressAt: expect.any(Number) }));
    expect(finish).toHaveBeenCalledWith('succeeded');
  });

  it.each([
    ['silence', '', 0],
    ['repeated event', `setInterval(() => console.log(JSON.stringify({type:'text',text:'same'})), 70)`, 1],
    ['heartbeats', `setInterval(() => console.log(JSON.stringify({type:'session',sessionId:'id'})), 70)`, 0],
    ['hard limit', `let count = 0; setInterval(() => console.log(JSON.stringify({type:'text',text:String(count++)})), 60)`, 2],
  ])('stops at the deadline with %s', async (_name, script, expectedExtensions) => {
    const progress = vi.fn();
    const finish = vi.fn();
    const runner = new SubprocessRunner({ dsh: {
      ...dshAdapter,
      build: () => ({ cmd: process.execPath, args: ['-e', `${script}; setTimeout(() => {}, 2000)`] }),
    } });
    const result = await runner.run(baseReq(PROFILES.dsh, {
      renewalPolicy: { initialSeconds: 0.25, extensionSeconds: 0.15, maxSeconds: 0.55 },
      reserveInvocation: () => ({ progress, finish }),
    }));
    expect(result.error).toBe('timeout');
    expect(progress.mock.lastCall?.[0].extensions).toBeLessThanOrEqual(expectedExtensions);
    if (_name === 'silence') expect(progress.mock.lastCall?.[0].firstOutputAt).toBeNull();
    if (_name === 'heartbeats') {
      expect(progress.mock.lastCall?.[0].firstOutputAt).toEqual(expect.any(Number));
      expect(progress.mock.lastCall?.[0].firstProgressAt).toBeUndefined();
    }
    if (_name === 'hard limit') expect(progress.mock.lastCall?.[0].extensions).toBe(expectedExtensions);
    expect(finish).toHaveBeenCalledWith('timeout');
  });

  it('reserves and finishes separate leases for JSON repair', async () => {
    const finishes = [vi.fn(), vi.fn()];
    const activities = [vi.fn(), vi.fn()];
    let count = 0;
    const runner = new SubprocessRunner({ dsh: {
      ...dshAdapter,
      build: () => ({ cmd: process.execPath, args: ['-e', `console.log(JSON.stringify({type:'final',text:${JSON.stringify(count++ === 0 ? '{}' : '{"verdict":"pass","score":5,"acceptanceChecks":[{"criterionIndex":0,"met":true,"evidence":"ok"}],"blockingIssues":[],"nonBlockingNotes":[],"questionsForUser":[]}')}}))`] }),
    } });
    let reserved = 0;
    const result = await runner.run(baseReq(PROFILES.dsh, {
      schema: ReviewVerdictSchema,
      reserveInvocation: () => ({ progress: activities[reserved]!, finish: finishes[reserved++]! }),
    }));
    expect(result).toMatchObject({ ok: true, invocations: 2 });
    expect(reserved).toBe(2);
    expect(finishes[0]).toHaveBeenCalledWith(
      'schema_invalid',
      expect.stringContaining('Schema validation failed:'),
    );
    expect(finishes[1]).toHaveBeenCalledWith('succeeded');
    expect(activities[1]).toHaveBeenCalledWith(expect.objectContaining({ extensions: 0 }));
  });

  it.each([false, true])('does not count cancellation before the CLI starts (supervised: %s)', async (supervised) => {
    const controller = new AbortController();
    const beginLaunch = vi.fn();
    const confirmLaunch = vi.fn();
    const releaseUnstarted = vi.fn();
    const runner = new SubprocessRunner({ codex: {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => {
        if (!supervised) controller.abort();
        return { cmd: process.execPath, args: ['-e', 'throw Error("unexpected launch")'] };
      },
      parse: () => ({}),
    } });
    const result = await runner.run(baseReq(PROFILES.codex, {
      signal: controller.signal,
      ...(supervised ? { registerWorkspaceProcess: () => controller.abort() } : {}),
      reserveInvocation: () => ({ beginLaunch, confirmLaunch, releaseUnstarted, progress: () => {}, finish: () => {} }),
    }));
    expect(result).toMatchObject({ error: 'aborted', invocations: 0 });
    expect(beginLaunch).not.toHaveBeenCalled();
    expect(confirmLaunch).not.toHaveBeenCalled();
    expect(releaseUnstarted).toHaveBeenCalledOnce();
  });

  it.each([false, true])('counts one when canceled after the CLI starts (supervised: %s)', async (supervised) => {
    const controller = new AbortController();
    const beginLaunch = vi.fn();
    const confirmLaunch = vi.fn(() => controller.abort());
    const releaseUnstarted = vi.fn();
    const runner = new SubprocessRunner({ codex: {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({ cmd: process.execPath, args: ['-e', 'setTimeout(() => {}, 10_000)'] }),
      parse: () => ({}),
    } });
    const result = await runner.run(baseReq(PROFILES.codex, {
      signal: controller.signal,
      ...(supervised ? { registerWorkspaceProcess: () => {} } : {}),
      reserveInvocation: () => ({ beginLaunch, confirmLaunch, releaseUnstarted, progress: () => {}, finish: () => {} }),
    }));
    expect(result).toMatchObject({ error: 'aborted', invocations: 1 });
    expect(beginLaunch).toHaveBeenCalledExactlyOnceWith();
    expect(confirmLaunch).toHaveBeenCalledOnce();
    expect(releaseUnstarted).not.toHaveBeenCalled();
  });

  it.each([false, true])('does not count an executable that failed to launch (supervised: %s)', async (supervised) => {
    const runner = new SubprocessRunner({ codex: {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({ cmd: join(import.meta.dirname, 'missing-test-executable'), args: [] }),
      parse: () => ({}),
    } });
    expect(await runner.run(baseReq(PROFILES.codex, {
      ...(supervised ? { registerWorkspaceProcess: () => {} } : {}),
    }))).toMatchObject({ error: 'not_installed', invocations: 0 });
  });

  it('releases an independent repair reservation canceled before its process starts', async () => {
    const controller = new AbortController();
    const beginLaunch = vi.fn();
    const confirmLaunch = vi.fn();
    const releaseUnstarted = vi.fn();
    const reserve = vi.fn(() => ({ beginLaunch, confirmLaunch, releaseUnstarted, progress: () => {}, finish: () => {} }));
    let builds = 0;
    const runner = new SubprocessRunner({ codex: {
      capabilities: WRITABLE_TEST_CAPS,
      build: req => {
        if (++builds === 2) {
          expect(req.sandbox).toBe('read-only');
          controller.abort();
        }
        return { cmd: process.execPath, args: ['-e', 'console.log("{}")'] };
      },
      parse: stdout => ({ text: stdout }),
    } });
    const result = await runner.run(baseReq(PROFILES.codex, {
      sandbox: 'workspace-write', schema: ReviewVerdictSchema, signal: controller.signal, reserveInvocation: reserve,
    }));
    expect(result).toMatchObject({ error: 'aborted', invocations: 1 });
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(confirmLaunch).toHaveBeenCalledOnce();
    expect(releaseUnstarted).toHaveBeenCalledOnce();
  });

  it('cancels a renewing supervised process promptly', async () => {
    const controller = new AbortController();
    const finish = vi.fn();
    const progress = vi.fn();
    const runner = new SubprocessRunner({ dsh: {
      ...dshAdapter,
      build: () => ({ cmd: process.execPath, args: ['-e', `setInterval(() => console.log(JSON.stringify({type:'text',text:String(Date.now())})), 40)`] }),
    } });
    const started = Date.now();
    const pending = runner.run(baseReq(PROFILES.dsh, {
      signal: controller.signal,
      registerWorkspaceProcess: () => {},
      renewalPolicy: { initialSeconds: 0.25, extensionSeconds: 0.15, maxSeconds: 5 },
      reserveInvocation: () => ({ progress, finish }),
    }));
    setTimeout(() => controller.abort(), 320);
    expect((await pending).error).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(finish).toHaveBeenCalledWith('aborted');
    const calls = progress.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(progress).toHaveBeenCalledTimes(calls);
  });

  it('does not renew when the final deadline reaches the 600-second limit', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const progress = vi.fn();
    try {
      const runner = new SubprocessRunner({ dsh: {
        ...dshAdapter,
        build: () => ({ cmd: process.execPath, args: ['-e', `console.log(JSON.stringify({type:'status',phase:'step_end',step:1})); setTimeout(() => console.log(JSON.stringify({type:'status',phase:'step_end',step:2})), 150); setTimeout(() => {}, 2000)`] }),
      } });
      const pending = runner.run(baseReq(PROFILES.dsh, {
        renewalPolicy: { initialSeconds: 0.4, extensionSeconds: 0.15, maxSeconds: 600 },
        reserveInvocation: () => ({ progress, finish: () => {} }),
      }));
      await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(expect.objectContaining({ firstProgressAt: expect.any(Number) })), { timeout: 1000 });
      now = 599_900;
      await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(expect.objectContaining({ extensions: 1 })), { timeout: 1000 });
      now = 599_999.5;
      const clockAdvance = setTimeout(() => { now = 600_000; }, 250);
      expect((await pending).error).toBe('timeout');
      clearTimeout(clockAdvance);
      expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ extensions: 1 }));
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps concurrent invocation clocks independent', async () => {
    const active = vi.fn();
    const silent = vi.fn();
    const runner = new SubprocessRunner({ dsh: {
      ...dshAdapter,
      build: (req) => ({ cmd: process.execPath, args: ['-e', req.prompt === 'active'
        ? `setTimeout(() => console.log(JSON.stringify({type:'text',text:'work'})), 150); setTimeout(() => console.log(JSON.stringify({type:'final',text:'done'})), 310)`
        : `setTimeout(() => {}, 2000)`] }),
    } });
    const policy = { initialSeconds: 0.25, extensionSeconds: 0.15, maxSeconds: 0.55 };
    const [first, second] = await Promise.all([
      runner.run(baseReq(PROFILES.dsh, { prompt: 'active', renewalPolicy: policy, reserveInvocation: () => ({ progress: active, finish: () => {} }) })),
      runner.run(baseReq(PROFILES.dsh, { prompt: 'silent', renewalPolicy: policy, reserveInvocation: () => ({ progress: silent, finish: () => {} }) })),
    ]);
    expect(first.ok).toBe(true);
    expect(second.error).toBe('timeout');
    expect(active).toHaveBeenLastCalledWith(expect.objectContaining({ extensions: 1 }));
    expect(silent).toHaveBeenLastCalledWith(expect.objectContaining({ extensions: 0 }));
  });

  it('uses the initial deadline for a final-only channel', async () => {
    const progress = vi.fn();
    const runner = new SubprocessRunner({ claude: {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({ cmd: process.execPath, args: ['-e', `setInterval(() => console.log('heartbeat'), 40)`] }),
      parse: (stdout) => ({ text: stdout }),
    } });
    const result = await runner.run(baseReq(PROFILES.claude, {
      renewalPolicy: { initialSeconds: 0.2, extensionSeconds: 0.15, maxSeconds: 0.6 },
      reserveInvocation: () => ({ progress, finish: () => {} }),
    }));
    expect(result.error).toBe('timeout');
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ extensions: 0 }));
  });

  it('finishes FakeRunner leases with actual model metadata', async () => {
    const finish = vi.fn();
    const reserve = vi.fn(() => ({ progress: vi.fn(), finish }));
    const runner = new FakeRunner({ [PROFILES.dsh.id]: ['done'] });
    expect((await runner.run(baseReq(PROFILES.dsh, { reserveInvocation: reserve }))).ok).toBe(true);
    expect(reserve).toHaveBeenCalledWith({ modelId: PROFILES.dsh.id, actualModel: PROFILES.dsh.model, channel: 'dsh' });
    expect(finish).toHaveBeenCalledWith('succeeded');
  });

  it('declares explicit ChannelCapabilities per channel and default-denies workspace-write unless capabilities.write === true before reserving budget', async () => {
    expect(claudeAdapter.capabilities).toEqual({
      write: true,
      resume: true,
      structuredOutput: 'native',
      usage: 'cost_usd',
      interrupt: 'process_group',
      chat: { sandbox: 'strict-no-tools', readScope: 'no-tool-reads' },
    });
    expect(codexAdapter.capabilities).toEqual({
      write: true,
      resume: true,
      structuredOutput: 'native',
      usage: 'tokens_only',
      interrupt: 'process_group',
      chat: { sandbox: 'read-only-tools', readScope: 'broader' },
    });
    expect(agyAdapter.capabilities).toEqual({
      write: true,
      resume: true,
      structuredOutput: 'native',
      usage: 'tokens_only',
      interrupt: 'process_group',
      chat: { sandbox: 'strict-no-tools', readScope: 'no-tool-reads' },
    });
    expect(dshAdapter.capabilities).toEqual({
      write: true,
      resume: true,
      structuredOutput: 'prompt',
      usage: 'tokens_only',
      interrupt: 'process_group',
      chat: { sandbox: 'read-only-tools', readScope: 'broader' },
    });

    const defaultRunner = new SubprocessRunner();
    expect(defaultRunner.canWrite('claude')).toBe(true);
    expect(defaultRunner.canWrite('codex')).toBe(true);
    expect(defaultRunner.canWrite('agy')).toBe(true);
    expect(defaultRunner.canWrite('dsh')).toBe(true);

    const build = vi.fn(() => ({ cmd: process.execPath, args: ['-v'] }));
    const reserveInvocation = vi.fn(() => true);

    // 1. Explicit write: false is rejected before reserving budget
    const readOnlyRunner = new SubprocessRunner({
      claude: {
        capabilities: { ...claudeAdapter.capabilities, write: false },
        build,
        parse: () => ({}),
      },
    });
    expect(readOnlyRunner.canWrite('claude')).toBe(false);
    const deniedExplicit = await readOnlyRunner.run(
      baseReq(PROFILES.claude, { sandbox: 'workspace-write', reserveInvocation }),
    );
    expect(deniedExplicit).toMatchObject({ ok: false, error: 'failed', invocations: 0, exitCode: null });
    expect(deniedExplicit.text).toMatch(/read-only|write/i);
    expect(build).not.toHaveBeenCalled();
    expect(reserveInvocation).not.toHaveBeenCalled();

    // 2. Omitted capabilities / omitted write: true is ALSO rejected (inverted safe default)
    const untypedStub = { build, parse: () => ({}) } as unknown as ChannelAdapter;
    const omittedRunner = new SubprocessRunner({ claude: untypedStub });
    expect(omittedRunner.canWrite('claude')).toBe(false);
    const deniedOmitted = await omittedRunner.run(
      baseReq(PROFILES.claude, { sandbox: 'workspace-write', reserveInvocation }),
    );
    expect(deniedOmitted).toMatchObject({ ok: false, error: 'failed', invocations: 0, exitCode: null });
    expect(build).not.toHaveBeenCalled();
    expect(reserveInvocation).not.toHaveBeenCalled();

    // 3. Capabilities.resume === false strips resumeSessionId cleanly without channel-name hardcoding
    const seenResumes: Array<string | undefined> = [];
    const nonResumeRunner = new SubprocessRunner({
      claude: {
        capabilities: { ...READ_ONLY_TEST_CAPS, resume: false },
        build: (r) => {
          seenResumes.push(r.resumeSessionId);
          return {
            cmd: process.execPath,
            args: [
              '-e',
              seenResumes.length === 1
                ? 'process.stdout.write("not json")'
                : 'process.stdout.write(JSON.stringify({ objections: [], nonBlockingNotes: [] }))',
            ],
          };
        },
        parse: (stdout) => ({ text: stdout, sessionId: 'ignored-session' }),
      },
    });
    const nonResumeRes = await nonResumeRunner.run({
      ...baseReq(PROFILES.claude, { resumeSessionId: 'stale-caller-session' }),
      schema: CriticReportSchema,
    });
    expect(nonResumeRes.ok).toBe(true);
    expect(seenResumes).toEqual([undefined, undefined]);
  });

  it('T2.0a: supervises workspace processes via process group whenever registerWorkspaceProcess is supplied without overriding TMPDIR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-writer-sup-'));
    try {
      const cwd = join(dir, 'work tree');
      mkdirSync(cwd);
      const seenTmpDirs: string[] = [];
      const seenSandboxes: string[] = [];
      const groups: number[] = [];
      const runner = new SubprocessRunner({
        codex: {
          capabilities: WRITABLE_TEST_CAPS,
          build: (req) => {
            seenSandboxes.push(req.sandbox);
            return {
              cmd: process.execPath,
              args: ['-e', 'console.log(JSON.stringify({ tmp: require("node:os").tmpdir() }))'],
            };
          },
          parse: (stdout, stderr, code) => {
            if (code !== 0) return { error: 'failed', text: stderr };
            seenTmpDirs.push((JSON.parse(stdout) as { tmp: string }).tmp);
            return { text: seenTmpDirs.length === 1 ? '{}' : '{"verdict":"pass","score":5,"acceptanceChecks":[{"criterionIndex":0,"met":true,"evidence":"ok"}],"blockingIssues":[],"nonBlockingNotes":[],"questionsForUser":[]}' };
          },
        },
      });
      const result = await runner.run(
        baseReq(PROFILES.codex, {
          cwd,
          sandbox: 'workspace-write',
          schema: ReviewVerdictSchema,
          resumeSessionId: 'writer-session',
          registerWorkspaceProcess: (pgid) => {
            groups.push(pgid);
          },
        }),
      );
      expect(result, result.text).toMatchObject({ ok: true, invocations: 2 });
      expect(groups).toHaveLength(2);
      expect(seenSandboxes).toEqual(['workspace-write', 'read-only']);
      expect(seenTmpDirs).toEqual([tmpdir(), tmpdir()]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['read-only', 'workspace-write'] as const)('reports launch failures in %s mode', async (sandbox) => {
    const adapter: ChannelAdapter = {
      capabilities: WRITABLE_TEST_CAPS,
      build: () => ({ cmd: '/nonexistent/ensem-missing-binary-xyz', args: [] }),
      parse: (stdout) => ({ text: stdout }),
    };
    const runner = new SubprocessRunner({ claude: adapter });
    const res = await runner.run(baseReq(PROFILES.claude, { sandbox }));
    expect(res).toMatchObject({ ok: false, error: 'not_installed', exitCode: null });
  });

  it('kills the process and returns timeout within 1s', async () => {
    const adapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({ cmd: 'sleep', args: ['5'] }),
      parse: (stdout) => ({ text: stdout }),
    };
    const runner = new SubprocessRunner({ claude: adapter });
    const t0 = Date.now();
    const res = await runner.run(baseReq(PROFILES.claude, { timeoutMs: 100 }));
    const elapsed = Date.now() - t0;
    expect(res.ok).toBe(false);
    expect(res.error).toBe('timeout');
    expect(elapsed).toBeLessThan(1_000);
  });

  it('streams chunks to onChunk', async () => {
    const adapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: ['-e', 'process.stdout.write("part1-"); setTimeout(() => process.stdout.write("part2"), 20);'],
      }),
      parse: (stdout) => ({ text: stdout }),
    };
    const runner = new SubprocessRunner({ claude: adapter });
    const chunks: string[] = [];
    const res = await runner.run(baseReq(PROFILES.claude), (c) => chunks.push(c));
    expect(res.ok).toBe(true);
    expect(chunks.join('')).toBe('part1-part2');
    expect(res.text).toBe('part1-part2');
  });

  it('reaps the supervised group after forced timeout before registering the next writer', async () => {
    let previousGroup: number | undefined;
    const req = baseReq(PROFILES.codex, {
      sandbox: 'workspace-write', timeoutMs: 600,
      registerWorkspaceProcess: pgid => {
        if (previousGroup) expect(() => process.kill(-previousGroup!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        previousGroup = pgid;
      },
    });
    const runner = new SubprocessRunner({ codex: {
      capabilities: WRITABLE_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        // Suspend our supervisor so the TERM grace period expires and the runner must use KILL.
        args: ['-e', previousGroup ? '' : "process.kill(process.ppid, 'SIGSTOP'); console.log('ready'); setInterval(() => {}, 1000)"],
      }),
      parse: () => ({}),
    } });
    expect(await runner.run(req)).toMatchObject({ error: 'timeout', text: 'ready\n' });
    expect((await runner.run(req)).ok).toBe(true);
  });

  it('nonzero exit returns failed with stderr text', async () => {
    const adapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: ['-e', 'process.stderr.write("boom detail"); process.exit(2);'],
      }),
      parse: (stdout, stderr, code) =>
        code === 0 ? { text: stdout } : { error: 'failed', text: stderr },
    };
    const runner = new SubprocessRunner({ claude: adapter });
    const res = await runner.run(baseReq(PROFILES.claude));
    expect(res.ok).toBe(false);
    expect(res.error).toBe('failed');
    expect(res.exitCode).toBe(2);
    expect(res.text).toContain('boom detail');
  });

  it('recognizes not_logged_in and rate_limited from channel output fixtures', () => {
    // claude
    expect(
      claudeAdapter.parse(
        JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login', session_id: 's1' }),
        '',
        1,
      ),
    ).toMatchObject({ error: 'not_logged_in', sessionId: 's1' });
    expect(
      claudeAdapter.parse(
        JSON.stringify({ is_error: true, api_error_status: 429, result: 'Rate limit exceeded' }),
        '',
        1,
      ),
    ).toMatchObject({ error: 'rate_limited' });

    // codex
    expect(
      codexAdapter.parse(
        '',
        'ERROR: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
        1,
      ),
    ).toMatchObject({ error: 'not_logged_in' });
    expect(codexAdapter.parse('', 'ERROR: 429 Too Many Requests: rate limit exceeded', 1)).toMatchObject({
      error: 'rate_limited',
    });
    expect(codexAdapter.parse('', 'ERROR: 429 Too Many Requests: usage limit reached', 1)).toMatchObject({
      error: 'usage_limit',
    });

    // agy
    expect(
      agyAdapter.parse(
        '',
        'Authentication required. Please visit the URL to log in:\nerror: authentication failed or timed out',
        1,
      ),
    ).toMatchObject({ error: 'not_logged_in' });
    expect(
      agyAdapter.parse(
        JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED: quota exceeded' } }),
        '',
        1,
      ),
    ).toMatchObject({ error: 'rate_limited' });

    // dsh (also strips macOS SecCodeCheckValidity noise)
    expect(
      dshAdapter.parse(
        '',
        '[1124:ERROR:codesign_util.cc:149] SecCodeCheckValidity\ndsh: MISSING_CREDENTIAL: no API key for provider',
        1,
      ),
    ).toMatchObject({ error: 'not_logged_in' });
    expect(dshAdapter.parse('', 'Error: 429 rate_limit_error', 1)).toMatchObject({
      error: 'rate_limited',
    });
  });

  it('distinguishes short-term rate_limited (retryAfterMs) from window usage_limit (resetAt) across channels and SubprocessRunner', async () => {
    const resetSec = 1_800_000_000;
    const resetMs = resetSec * 1000;

    // 1. claude: 429 + pipe epoch or resets_at -> usage_limit with resetAt; short Retry after -> rate_limited with retryAfterMs
    expect(
      claudeAdapter.parse(
        JSON.stringify({
          type: 'result',
          is_error: true,
          api_error_status: 429,
          result: `Claude AI usage limit reached|${resetSec}`,
        }),
        '',
        1,
      ),
    ).toMatchObject({ error: 'usage_limit', resetAt: resetMs });
    expect(
      claudeAdapter.parse(
        JSON.stringify({
          type: 'result',
          is_error: true,
          api_error_status: 429,
          result: '429 Too Many Requests. Retry after 25s',
        }),
        '',
        1,
      ),
    ).toMatchObject({ error: 'rate_limited', retryAfterMs: 25_000 });

    // 2. codex: 429 + structured resets_at -> usage_limit with resetAt
    expect(
      codexAdapter.parse(
        `${JSON.stringify({
          type: 'turn.failed',
          error: { message: '429 Too Many Requests', resets_at: resetSec },
        })}\n`,
        '',
        1,
      ),
    ).toMatchObject({ error: 'usage_limit', resetAt: resetMs });

    // 3. agy: 429 + Resets in 134h4m7s -> usage_limit with window resetAt
    const beforeAgy = Date.now();
    const agyQuota = agyAdapter.parse(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'ERROR',
          error: 'RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 2h30m.',
        },
      }),
      '',
      1,
    );
    expect(agyQuota.error).toBe('usage_limit');
    expect(agyQuota.resetAt).toBeGreaterThanOrEqual(beforeAgy + (2 * 3600 + 30 * 60) * 1000 - 50);

    // 4. dsh: 429 + ISO resetAt -> usage_limit with resetAt
    const iso = '2027-01-15T08:30:00Z';
    expect(
      dshAdapter.parse(
        `${JSON.stringify({ type: 'error', message: `429 quota exceeded, resets at ${iso}` })}\n`,
        '',
        1,
      ),
    ).toMatchObject({ error: 'usage_limit', resetAt: Date.parse(iso) });

    // 5. SubprocessRunner propagates resetAt and finishes lease with usage_limit
    const finish = vi.fn();
    const runner = new SubprocessRunner({
      codex: {
        ...codexAdapter,
        build: () => ({
          cmd: process.execPath,
          args: [
            '-e',
            `console.log(${JSON.stringify(
              JSON.stringify({
                type: 'turn.failed',
                error: { message: '429 usage limit', resets_at: resetSec },
              }),
            )}); process.exit(1);`,
          ],
        }),
      },
    });
    const res = await runner.run(
      baseReq(PROFILES.codex, {
        reserveInvocation: () => ({ progress: () => {}, finish }),
      }),
    );
    expect(res).toMatchObject({ ok: false, error: 'usage_limit', resetAt: resetMs });
    expect(finish).toHaveBeenCalledWith('usage_limit', expect.stringContaining('429 usage limit'));
  });

  it('retries once on schema_invalid with the validation error in the prompt', async () => {
    const promptsSeen: string[] = [];
    const resumesSeen: Array<string | undefined> = [];
    let callCount = 0;
    const adapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: (req) => {
        promptsSeen.push(req.prompt);
        resumesSeen.push(req.resumeSessionId);
        callCount += 1;
        const out =
          callCount === 1
            ? 'not valid json'
            : JSON.stringify({
                verdict: 'pass',
                score: 5,
                acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Fixed on retry' }],
                blockingIssues: [],
                nonBlockingNotes: [],
                questionsForUser: [],
              });
        return {
          cmd: process.execPath,
          args: ['-e', `process.stdout.write(${JSON.stringify(out)})`],
        };
      },
      parse: (stdout) => ({ text: stdout, sessionId: 'sess-retry-1' }),
    };
    const runner = new SubprocessRunner({ dsh: adapter });
    const res = await runner.run({
      ...baseReq(PROFILES.dsh),
      schema: ReviewVerdictSchema,
    });
    expect(res.ok).toBe(true);
    expect(callCount).toBe(2);
    expect(promptsSeen[1]).toContain('Schema validation failed');
    expect(resumesSeen[1]).toBe('sess-retry-1');
    expect(res.json).toEqual({
      verdict: 'pass',
      score: 5,
      acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Fixed on retry' }],
      blockingIssues: [],
      nonBlockingNotes: [],
      questionsForUser: [],
    });

    // 两次都不合法则返回 schema_invalid，不再无限重试。
    let badCalls = 0;
    const alwaysBad: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => {
        badCalls += 1;
        return { cmd: process.execPath, args: ['-e', 'process.stdout.write("{}")'] };
      },
      parse: (stdout) => ({ text: stdout }),
    };
    const badRes = await new SubprocessRunner({ dsh: alwaysBad }).run({
      ...baseReq(PROFILES.dsh),
      schema: ReviewVerdictSchema,
    });
    expect(badCalls).toBe(2);
    expect(badRes.ok).toBe(false);
    expect(badRes.error).toBe('schema_invalid');
  });

  it('builds exact CLI arguments per channel for read-only, workspace-write, none, resume, model, and schema', () => {
    // 1. claude（升级为 stream-json + --verbose + --include-partial-messages，并支持 --effort）
    const claudeWrite = claudeAdapter.build(
      baseReq(
        { ...PROFILES.claude, reasoningEffort: 'high' },
        {
          sandbox: 'workspace-write',
          resumeSessionId: 'uuid-1',
          schema: ReviewVerdictSchema,
        },
      ),
    );
    expect(claudeWrite.cmd).toBe('claude');
    expect(claudeWrite.stdin).toBe('Say hello');
    expect(claudeWrite.args).toEqual(
      expect.arrayContaining([
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--permission-prompts',
        'none',
        '--model',
        'claude-opus-4-6',
        '--effort',
        'high',
        '--permission-mode',
        'acceptEdits',
        '--resume',
        'uuid-1',
        '--json-schema',
      ]),
    );
    const claudeWriteSettings = JSON.parse(
      claudeWrite.args[claudeWrite.args.indexOf('--settings') + 1]!,
    ) as { disableAllHooks?: boolean; sandbox?: Record<string, unknown> };
    expect(claudeWriteSettings.sandbox).toEqual({
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
    });
    const claudeRo = claudeAdapter.build(baseReq(PROFILES.claude, { sandbox: 'read-only' }));
    expect(claudeRo.args).toContain('Read,Glob,Grep');
    const claudeNone = claudeAdapter.build(baseReq(PROFILES.claude, { sandbox: 'none' }));
    expect(claudeNone.args).toContain('--no-session-persistence');

    // 2. codex（包含 approval_policy="never" 与临时 schema 文件清理）
    const codexWrite = codexAdapter.build(
      baseReq(PROFILES.codex, {
        cwd: '/repo/ws',
        sandbox: 'workspace-write',
        schema: ReviewVerdictSchema,
      }),
    );
    expect(codexWrite.cmd).toBe('codex');
    expect(codexWrite.args).toEqual(
      expect.arrayContaining([
        'exec',
        '--json',
        '-c',
        'approval_policy="never"',
        '-s',
        'workspace-write',
        '-m',
        'gpt-5.3-codex',
        '-C',
        '/repo/ws',
        '--output-schema',
        '-',
      ]),
    );
    const schemaIdx = codexWrite.args.indexOf('--output-schema');
    const schemaPath = codexWrite.args[schemaIdx + 1]!;
    expect(existsSync(schemaPath)).toBe(true);
    codexWrite.cleanup?.();
    expect(existsSync(schemaPath)).toBe(false);

    const codexResume = codexAdapter.build(
      baseReq(PROFILES.codex, { sandbox: 'workspace-write', resumeSessionId: 'th-1' }),
    );
    expect(codexResume.args.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(codexResume.args).not.toContain('-s');
    expect(codexResume.args).not.toContain('-C');
    expect(codexResume.args).toContain('sandbox_mode="workspace-write"');
    expect(codexResume.args.slice(-2)).toEqual(['th-1', '-']);

    // 3. agy（严禁 --dangerously-skip-permissions，使用 stream-json + -p=）
    const agyWrite = agyAdapter.build(
      baseReq(PROFILES.agy, {
        sandbox: 'workspace-write',
        resumeSessionId: 'conv-1',
        schema: ReviewVerdictSchema,
      }),
    );
    expect(agyWrite.args).not.toContain('--dangerously-skip-permissions');
    expect(agyWrite.args).toEqual(
      expect.arrayContaining([
        '--model',
        'gemini-2.5-pro-high',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--sandbox',
        '--mode',
        'accept-edits',
        '--conversation',
        'conv-1',
        '--json-schema',
        '-p=',
      ]),
    );
    expect(JSON.parse(agyWrite.stdin!.trim())).toEqual({
      event: 'user',
      message: { role: 'user', content: 'Say hello' },
    });

    const agyRo = agyAdapter.build(baseReq(PROFILES.agy, { sandbox: 'read-only' }));
    expect(agyRo.args).not.toContain('--effort');
    expect(agyRo.args.join(' ')).toContain('write_file(*)');
    expect(agyRo.args.join(' ')).toContain('command(*)');

    // agy with reasoningEffort strips any variant suffix to prevent CLI conflict ("--model ...-medium conflicts with --effort=high")
    const agyBaseEffort = agyAdapter.build(
      baseReq({ ...PROFILES.agy, model: 'gemini-2.5-pro', reasoningEffort: 'high' }, { sandbox: 'read-only' }),
    );
    expect(agyBaseEffort.args.slice(0, 4)).toEqual(['--model', 'gemini-2.5-pro', '--effort', 'high']);

    const agySuffixedEffort = agyAdapter.build(
      baseReq({ ...PROFILES.agy, model: 'gemini-2.5-pro-medium', reasoningEffort: 'high' }, { sandbox: 'read-only' }),
    );
    expect(agySuffixedEffort.args.slice(0, 4)).toEqual(['--model', 'gemini-2.5-pro', '--effort', 'high']);

    // Verify claude stream-json delta streaming, NDJSON result parsing, and registry reasoningEffort rules across channels
    const claudeStreamLines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-stream-1' }),
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Part A ' } },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Part B' } },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 's-stream-1',
        total_cost_usd: 0.031,
        result: 'Part A Part B',
        structured_output: {
          verdict: 'pass',
          score: 5,
          acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'clean' }],
          blockingIssues: [],
          nonBlockingNotes: [],
          questionsForUser: [],
        },
      }),
    ].join('\n');
    expect(claudeAdapter.extractStreamChunk!(claudeStreamLines)).toBe('Part A Part B');
    expect(claudeAdapter.parse(claudeStreamLines, '', 0)).toEqual({
      text: 'Part A Part B',
      json: {
        verdict: 'pass',
        score: 5,
        acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'clean' }],
        blockingIssues: [],
        nonBlockingNotes: [],
        questionsForUser: [],
      },
      sessionId: 's-stream-1',
      costUsd: 0.031,
    });

    const tmpCfgDir = mkdtempSync(join(tmpdir(), 'ensem-models-effort-'));
    try {
      const cfgFile = join(tmpCfgDir, 'models.json');
      mkdirSync(tmpCfgDir, { recursive: true });
      writeFileSync(
        cfgFile,
        JSON.stringify([
          { ...PROFILES.claude, reasoningEffort: 'high' },
          { ...PROFILES.codex, reasoningEffort: 'xhigh' },
          { ...PROFILES.agy, model: 'gemini-2.5-flash', reasoningEffort: 'xhigh' },
          { ...PROFILES.agy, id: 'pro-med', model: 'gemini-2.5-pro', reasoningEffort: 'medium' },
        ]),
      );
      const loaded = defaultProfiles(cfgFile);
      expect(loaded.map((m) => m.reasoningEffort)).toEqual(['high', 'xhigh', 'xhigh', 'medium']);

      // Structural guards reject Orchestrator fixed-pipeline models and dsh, without hardcoding vendor model version tiers
      writeFileSync(
        cfgFile,
        JSON.stringify([{ ...PROFILES.agy, model: 'gemini-pro-orchestrator', reasoningEffort: 'high' }]),
      );
      expect(() => defaultProfiles(cfgFile)).toThrow(/orchestrator/i);

      writeFileSync(
        cfgFile,
        JSON.stringify([{ ...PROFILES.agy, model: 'gemini-2.5-pro', reasoningEffort: 'xhigh' }]),
      );
      expect(defaultProfiles(cfgFile)[0]?.reasoningEffort).toBe('xhigh');

      writeFileSync(
        cfgFile,
        JSON.stringify([{ ...PROFILES.dsh, reasoningEffort: 'low' }]),
      );
      expect(() => defaultProfiles(cfgFile)).toThrow(/reasoningEffort/i);
    } finally {
      rmSync(tmpCfgDir, { recursive: true, force: true });
    }

    // 4. dsh（支持 --patch 临时切模型 + 提示词注入 schema + 清理临时文件）
    const dshWrite = dshAdapter.build(
      baseReq(PROFILES.dsh, {
        sandbox: 'workspace-write',
        resumeSessionId: 'session-9',
        schema: ReviewVerdictSchema,
      }),
    );
    expect(dshWrite.args).toEqual(
      expect.arrayContaining([
        '--profile',
        'headless',
        '--json',
        '--permission-mode',
        'workspace-write',
        '--approval-policy',
        'never',
        '--session-id',
        'session-9',
        '--patch',
        '-',
      ]),
    );
    expect(dshWrite.stdin).toContain('JSON Schema');
    const patchIdx = dshWrite.args.indexOf('--patch');
    const patchPath = dshWrite.args[patchIdx + 1]!;
    expect(existsSync(patchPath)).toBe(true);
    dshWrite.cleanup?.();
    expect(existsSync(patchPath)).toBe(false);
  });

  it('FakeRunner replays scripted replies in order per model', async () => {
    const samplePass = {
      verdict: 'pass' as const,
      score: 4 as const,
      acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }],
      blockingIssues: [],
      nonBlockingNotes: [],
      questionsForUser: [],
    };
    const fake = new FakeRunner({
      'gpt-codex': [
        'first reply',
        { json: samplePass, costUsd: 0.02, sessionId: 's-codex' },
        { error: 'rate_limited', retryAfterMs: 30_000 },
      ],
      'claude-opus': ['claude reply'],
    });

    const r1 = await fake.run(baseReq(PROFILES.codex));
    expect(r1).toMatchObject({ ok: true, text: 'first reply' });

    const r2 = await fake.run({ ...baseReq(PROFILES.codex), schema: ReviewVerdictSchema });
    expect(r2).toMatchObject({
      ok: true,
      json: samplePass,
      costUsd: 0.02,
      sessionId: 's-codex',
    });

    const r3 = await fake.run(baseReq(PROFILES.claude));
    expect(r3).toMatchObject({ ok: true, text: 'claude reply' });

    const r4 = await fake.run(baseReq(PROFILES.codex));
    expect(r4).toMatchObject({ ok: false, error: 'rate_limited', retryAfterMs: 30_000 });

    expect(fake.calls).toHaveLength(4);
  });

  it('T1.4.1: avoids false-positive error classification from model prose and handles agy denied_actions', () => {
    // 1. 模型正文里含 429 / 401 Unauthorized 但退出码非 0 时不应误杀为 rate_limited / not_logged_in
    const codexNormalFail = codexAdapter.parse(
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Test failed at auth.test.ts:429 expected 401 Unauthorized or quota check' },
      }),
      'Command exited with code 1',
      1,
    );
    expect(codexNormalFail.error).toBe('failed');

    // 2. agy 触发 denied_actions 且无有效输出时应判定为 failed 而非静默成功
    const agyDenied = agyAdapter.parse(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'c-denied',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'write_file', target: '/outside/x.txt' }],
        },
      }),
      '',
      0,
    );
    expect(agyDenied.error).toBe('failed');
  });

  it('deduplicates the resumed writer prompt and downgrades schema repair to read-only', async () => {
    const seenReqs: Array<RunRequest<unknown>> = [];
    let attempt = 0;
    const retryAdapter: ChannelAdapter = {
      capabilities: WRITABLE_TEST_CAPS,
      build: (req) => {
        seenReqs.push(req);
        attempt += 1;
        const out =
          attempt === 1
            ? 'bad json'
            : JSON.stringify({
                verdict: 'pass',
                score: 4,
                acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'repaired' }],
                blockingIssues: [],
                nonBlockingNotes: [],
                questionsForUser: [],
              });
        return { cmd: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(out)})`] };
      },
      parse: (stdout) => ({ text: stdout, sessionId: 'sess-keep' }),
    };
    const longPrompt = 'LONG_ORIGINAL_TASK_PROMPT_DO_NOT_REPEAT';
    const retryRes = await new SubprocessRunner({ claude: retryAdapter }).run({
      ...baseReq(PROFILES.claude, { prompt: longPrompt, sandbox: 'workspace-write' }),
      schema: ReviewVerdictSchema,
    });
    expect(retryRes.ok).toBe(true);
    expect(seenReqs).toHaveLength(2);
    expect(seenReqs[1]?.resumeSessionId).toBe('sess-keep');
    expect(seenReqs[1]?.prompt).not.toContain(longPrompt);
    expect(seenReqs[1]?.sandbox).toBe('read-only');
  });

  it('buffers split NDJSON chunks', async () => {
    const line1 = JSON.stringify({ event: 'step_update', step_update: { text_delta: '你好' } });
    const line2 = JSON.stringify({ event: 'step_update', step_update: { text_delta: '世界' } });
    const resLine = JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '你好世界' } });
    const fullStream = `${line1}\n${line2}\n${resLine}\n`;
    const cut = Math.floor(line1.length / 2);
    const partA = fullStream.slice(0, cut);
    const partB = fullStream.slice(cut);
    const splitScript = [
      `process.stdout.write(${JSON.stringify(partA)});`,
      `setTimeout(() => process.stdout.write(${JSON.stringify(partB)}), 15);`,
    ].join(' ');
    const splitAdapter: ChannelAdapter = {
      ...agyAdapter,
      build: () => ({ cmd: process.execPath, args: ['-e', splitScript] }),
    };
    const streamed: string[] = [];
    const streamRes = await new SubprocessRunner({ agy: splitAdapter }).run(baseReq(PROFILES.agy), (c) =>
      streamed.push(c),
    );
    expect(streamRes.ok).toBe(true);
    expect(streamed.join('')).toBe('你好世界');
  });

  it('M1.2: enforces reserveInvocation before both initial run and schema-repair retry so callBudget=1 spawns at most 1 process', async () => {
    let spawnedProcesses = 0;
    let remainingBudget = 1;
    const plainTextAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => {
        spawnedProcesses += 1;
        return {
          cmd: process.execPath,
          args: ['-e', 'process.stdout.write("plain text non-json output")'],
        };
      },
      parse: (stdout) => ({ text: stdout, sessionId: 'sess-plain' }),
    };

    const runner = new SubprocessRunner({ claude: plainTextAdapter });
    const res = await runner.run({
      ...baseReq(PROFILES.claude),
      schema: ReviewVerdictSchema,
      reserveInvocation: () => {
        if (remainingBudget <= 0) return false;
        remainingBudget -= 1;
        return true;
      },
    });

    expect(spawnedProcesses).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.error).toBe('schema_invalid');
    expect(res.diagnostic).toContain('Schema validation failed');
    expect(res.invocations).toBe(1);
    expect(remainingBudget).toBe(0);
  });

  it('T1.13: suppresses global hooks and CLI auto-update in headless invocations and forwards adapter env to child process', async () => {
    for (const sandbox of ['none', 'read-only', 'workspace-write'] as const) {
      const built = claudeAdapter.build(baseReq(PROFILES.claude, { sandbox }));
      expect(built.env).toMatchObject({ CLAUDE_CODE_SESSION_ATTENDED: '0' });
      const settingsIdx = built.args.indexOf('--settings');
      expect(settingsIdx).toBeGreaterThan(-1);
      const parsedSettings = JSON.parse(built.args[settingsIdx + 1]!) as Record<string, unknown>;
      expect(parsedSettings.disableAllHooks).toBe(true);
      if (sandbox === 'workspace-write') {
        expect(parsedSettings.sandbox).toEqual({
          enabled: true,
          autoAllowBashIfSandboxed: true,
          allowUnsandboxedCommands: false,
        });
      }
    }

    for (const sandbox of ['none', 'read-only', 'workspace-write'] as const) {
      const built = agyAdapter.build(baseReq(PROFILES.agy, { sandbox }));
      expect(built.env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    }

    const envProbeAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: (req) => {
        const claudeBuilt = claudeAdapter.build(req);
        const agyBuilt = agyAdapter.build({ ...req, profile: PROFILES.agy });
        return {
          cmd: process.execPath,
          args: [
            '-e',
            'process.stdout.write(JSON.stringify({ attended: process.env.CLAUDE_CODE_SESSION_ATTENDED, agyNoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE }))',
          ],
          env: { ...claudeBuilt.env, ...agyBuilt.env },
        };
      },
      parse: (stdout) => ({ text: stdout }),
    };

    const res = await new SubprocessRunner({ claude: envProbeAdapter }).run(baseReq(PROFILES.claude));
    expect(res.ok).toBe(true);
    expect(JSON.parse(res.text)).toEqual({
      attended: '0',
      agyNoUpdate: 'true',
    });
  });

  it('T2.0a: redacts secrets in both ok=true text and structured json outputs', async () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEASecret\n-----END RSA PRIVATE KEY-----';
    const payload = JSON.stringify({
      verdict: 'pass',
      score: 4,
      acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }],
      blockingIssues: [],
      nonBlockingNotes: [`saw key sk-live-secret9876543210`, `saw pem:\n${pem}`],
      questionsForUser: [],
    });
    const leakAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({ cmd: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(payload)})`] }),
      parse: (stdout) => ({ text: stdout }),
    };
    const res = await new SubprocessRunner({ claude: leakAdapter }).run({
      ...baseReq(PROFILES.claude, { sandbox: 'read-only' }),
      schema: ReviewVerdictSchema,
    });
    expect(res.ok).toBe(true);
    expect(res.text).not.toContain('sk-live-secret9876543210');
    expect(res.text).not.toContain('MIIEpAIBAAKCAQEASecret');
    expect(res.json?.nonBlockingNotes.join('\n')).not.toContain('sk-live-secret9876543210');
    expect(res.json?.nonBlockingNotes.join('\n')).not.toContain('MIIEpAIBAAKCAQEASecret');
    expect(res.json?.nonBlockingNotes.join('\n')).toContain('[REDACTED]');
  });

  it('T2.0c-1: aborts running subprocess groups via AbortSignal, scopes ELECTRON_RUN_AS_NODE to supervisor only, and supports custom dsh provider', async () => {
    // 1. AbortSignal terminates supervised process group immediately and returns error='aborted'
    let capturedPgid: number | undefined;
    const ac = new AbortController();
    const sleepAdapter: ChannelAdapter = {
      capabilities: WRITABLE_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: ['-e', 'console.log("started"); setInterval(() => {}, 1000);'],
      }),
      parse: (stdout) => ({ text: stdout }),
    };
    const runner = new SubprocessRunner({ codex: sleepAdapter });
    const runPromise = runner.run(
      baseReq(PROFILES.codex, {
        sandbox: 'workspace-write',
        timeoutMs: 30_000,
        signal: ac.signal,
        registerWorkspaceProcess: (pgid) => {
          capturedPgid = pgid;
        },
      }),
      (chunk) => {
        if (chunk.includes('started')) ac.abort();
      },
    );
    const t0 = Date.now();
    const res = await runPromise;
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(res.ok).toBe(false);
    expect(res.error).toBe('aborted');
    expect(capturedPgid).toBeDefined();
    expect(() => process.kill(-capturedPgid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

    // 2. Supervised child does NOT inherit synthetic ELECTRON_RUN_AS_NODE when unset in caller env
    const prevElectronNode = process.env.ELECTRON_RUN_AS_NODE;
    delete process.env.ELECTRON_RUN_AS_NODE;
    try {
      const envCheck = await new SubprocessRunner({
        codex: {
          capabilities: WRITABLE_TEST_CAPS,
          build: () => ({
            cmd: process.execPath,
            args: [
              '-e',
              'process.stdout.write(JSON.stringify({ electronNode: process.env.ELECTRON_RUN_AS_NODE ?? null }))',
            ],
          }),
          parse: (stdout) => ({ text: stdout }),
        },
      }).run(
        baseReq(PROFILES.codex, {
          sandbox: 'workspace-write',
          registerWorkspaceProcess: () => {},
        }),
      );
      expect(envCheck.ok).toBe(true);
      expect(JSON.parse(envCheck.text)).toEqual({ electronNode: null });
    } finally {
      if (prevElectronNode !== undefined) process.env.ELECTRON_RUN_AS_NODE = prevElectronNode;
    }

    // 3. dshAdapter uses profile.provider when configured
    const customDshProfile: ModelProfile = {
      ...PROFILES.dsh,
      provider: 'openrouter',
      model: 'gateway/deepseek/deepseek-flash',
    };
    const customBuilt = dshAdapter.build(baseReq(customDshProfile));
    const patchIdx = customBuilt.args.indexOf('--patch');
    expect(patchIdx).toBeGreaterThan(-1);
    const patchPath = customBuilt.args[patchIdx + 1]!;
    expect(readFileSync(patchPath, 'utf8')).toContain('provider: "openrouter"');
    customBuilt.cleanup?.();
  });

  it('T2.0c-3: buffers streaming onChunk across split token boundaries to redact secrets and caps oversized failure output', async () => {
    const splitSecretAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: [
          '-e',
          [
            'process.stdout.write("Key: sk-");',
            'setTimeout(() => process.stdout.write("live-split"), 15);',
            'setTimeout(() => process.stdout.write("secret1234567890\\nNext line\\n"), 30);',
          ].join(' '),
        ],
      }),
      parse: (stdout) => ({ text: stdout }),
    };
    const chunks: string[] = [];
    const splitRes = await new SubprocessRunner({ claude: splitSecretAdapter }).run(
      baseReq(PROFILES.claude),
      (chunk) => chunks.push(chunk),
    );
    expect(splitRes.ok).toBe(true);
    const joined = chunks.join('');
    expect(joined).not.toContain('sk-live-splitsecret1234567890');
    expect(joined).toContain('Key: [REDACTED]');
    expect(joined).toContain('Next line');

    const noisyFailAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: [
          '-e',
          'process.stderr.write("ERR_HEAD_MARKER\\n" + "x".repeat(100000) + "\\nERR_TAIL_MARKER\\n", () => process.exit(1));',
        ],
      }),
      parse: (_stdout, stderr) => ({ error: 'failed', text: stderr }),
    };
    const noisyRes = await new SubprocessRunner({ claude: noisyFailAdapter }).run(
      baseReq(PROFILES.claude),
    );
    expect(noisyRes.ok).toBe(false);
    expect(noisyRes.text.length).toBeLessThanOrEqual(40_000);
    expect(noisyRes.text).toContain('ERR_HEAD_MARKER');
    expect(noisyRes.text).toContain('ERR_TAIL_MARKER');
  });

  it('T2.0c-4: redacts streaming PEM keys across partial END and multi-block streams, guards Bearer/KEY= on overlong lines, and preserves explicit ELECTRON_RUN_AS_NODE', async () => {
    // Case 1: -----END PRIVATE KEY----- arrives without trailing newline
    const pemNoNlAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: [
          '-e',
          [
            'process.stdout.write("-----BEGIN PRIVATE KEY-----\\nSUPER_SECRET_PEM_BODY_12345\\n-----END PRIVATE KEY-----");',
            'setTimeout(() => process.stdout.write("\\ndone\\n"), 20);',
          ].join(' '),
        ],
      }),
      parse: (stdout) => ({ text: stdout }),
    };
    const chunks1: string[] = [];
    await new SubprocessRunner({ claude: pemNoNlAdapter }).run(baseReq(PROFILES.claude), (c) =>
      chunks1.push(c),
    );
    expect(chunks1.join('')).not.toContain('SUPER_SECRET_PEM_BODY_12345');
    expect(chunks1.join('')).toContain('[REDACTED]');
    expect(chunks1.join('')).toContain('done');

    // Case 2: Public CERTIFICATE followed immediately by unclosed PRIVATE KEY
    const certThenKeyAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: [
          '-e',
          [
            'process.stdout.write("-----BEGIN CERTIFICATE-----\\nPUBLIC_CERT_OK\\n-----END CERTIFICATE-----\\n-----BEGIN PRIVATE KEY-----\\nSECRET_KEY_2_BODY\\n");',
            'setTimeout(() => process.stdout.write("-----END PRIVATE KEY-----\\n"), 20);',
          ].join(' '),
        ],
      }),
      parse: (stdout) => ({ text: stdout }),
    };
    const chunks2: string[] = [];
    await new SubprocessRunner({ claude: certThenKeyAdapter }).run(baseReq(PROFILES.claude), (c) =>
      chunks2.push(c),
    );
    expect(chunks2.join('')).toContain('PUBLIC_CERT_OK');
    expect(chunks2.join('')).not.toContain('SECRET_KEY_2_BODY');
    expect(chunks2.join('')).toContain('[REDACTED]');

    // Case 3: Overlong single line where Bearer <token> sits at the cut boundary, plus no-whitespace long blob
    const longLineAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: [
          '-e',
          [
            'const prefix = "a ".repeat(2044) + "Bearer ";',
            'process.stdout.write(prefix + "x".repeat(5000));',
            'setTimeout(() => process.stdout.write("_tailtoken999 " + "B".repeat(18000) + "\\n"), 20);',
          ].join(' '),
        ],
      }),
      parse: (stdout) => ({ text: stdout }),
    };
    const chunks3: string[] = [];
    await new SubprocessRunner({ claude: longLineAdapter }).run(baseReq(PROFILES.claude), (c) =>
      chunks3.push(c),
    );
    expect(chunks3.join('')).not.toContain('_tailtoken999');
    expect(chunks3.join('')).toContain('[REDACTED] (oversized output line truncated)');

    // Case 3b: >16KB whitespace-free line containing an earlier secret AND a split secret at the tail
    const noWsTailSplitAdapter: ChannelAdapter = {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({
        cmd: process.execPath,
        args: [
          '-e',
          [
            'process.stdout.write("a=1&FIRST_SECRET=sk-1234567890abcdef&pad=" + "A".repeat(16500) + "&SECOND_SECRET=sk-");',
            'setTimeout(() => process.stdout.write("splitTailSecret987654\\n"), 20);',
          ].join(' '),
        ],
      }),
      parse: (stdout) => ({ text: stdout }),
    };
    const chunks3b: string[] = [];
    await new SubprocessRunner({ claude: noWsTailSplitAdapter }).run(
      baseReq(PROFILES.claude),
      (c) => chunks3b.push(c),
    );
    expect(chunks3b.join('')).not.toContain('sk-1234567890abcdef');
    expect(chunks3b.join('')).not.toContain('splitTailSecret987654');

    // Case 4: Explicit ELECTRON_RUN_AS_NODE=1 preserved even if outer env had ENSEM_STRIP_ELECTRON_RUN_AS_NODE=1
    const prevStrip = process.env.ENSEM_STRIP_ELECTRON_RUN_AS_NODE;
    process.env.ENSEM_STRIP_ELECTRON_RUN_AS_NODE = '1';
    try {
      const explicitElectronAdapter: ChannelAdapter = {
        capabilities: READ_ONLY_TEST_CAPS,
        build: () => ({
          cmd: process.execPath,
          args: ['-e', 'process.stdout.write("ERAN=" + (process.env.ELECTRON_RUN_AS_NODE ?? "unset"))'],
          env: { ELECTRON_RUN_AS_NODE: '1' },
        }),
        parse: (stdout) => ({ text: stdout }),
      };
      const res4 = await new SubprocessRunner({ claude: explicitElectronAdapter }).run({
        ...baseReq(PROFILES.claude),
        registerWorkspaceProcess: () => {},
      });
      expect(res4.ok).toBe(true);
      expect(res4.text).toBe('ERAN=1');
    } finally {
      if (prevStrip === undefined) delete process.env.ENSEM_STRIP_ELECTRON_RUN_AS_NODE;
      else process.env.ENSEM_STRIP_ELECTRON_RUN_AS_NODE = prevStrip;
    }
  });

  it('places dsh --patch in launcher options before headless app flags', () => {
    const built = dshAdapter.build(
      baseReq(
        {
          ...PROFILES.dsh,
          provider: 'gateway',
          model: 'deepseek/deepseek-flash',
        },
        { sandbox: 'workspace-write', resumeSessionId: 'session-42' },
      ),
    );
    try {
      const profileIdx = built.args.indexOf('--profile');
      const patchIdx = built.args.indexOf('--patch');
      const jsonIdx = built.args.indexOf('--json');
      const permIdx = built.args.indexOf('--permission-mode');
      const sessionIdx = built.args.indexOf('--session-id');

      expect(profileIdx).toBe(0);
      expect(built.args[1]).toBe('headless');
      expect(patchIdx).toBe(2);
      expect(jsonIdx).toBeGreaterThan(patchIdx + 1);
      expect(permIdx).toBeGreaterThan(jsonIdx);
      expect(sessionIdx).toBeGreaterThan(permIdx);
      expect(built.args.at(-1)).toBe('-');
    } finally {
      built.cleanup?.();
    }
  });

  it('splits a provider-qualified dsh model id into the patch provider and model', () => {
    const built = dshAdapter.build(baseReq({ ...PROFILES.dsh, model: 'gateway/deepseek/deepseek-flash' }));
    try {
      const patchIdx = built.args.indexOf('--patch');
      expect(patchIdx).toBeGreaterThan(-1);
      const yaml = readFileSync(built.args[patchIdx + 1]!, 'utf8');
      expect(yaml).toContain('provider: "gateway"');
      expect(yaml).toContain('model: "deepseek/deepseek-flash"');
    } finally {
      built.cleanup?.();
    }
  });

  it('keeps an explicit dsh provider and strips a duplicated model prefix', () => {
    const built = dshAdapter.build(baseReq({
      ...PROFILES.dsh,
      provider: 'gateway',
      model: 'gateway/deepseek/deepseek-flash',
    }));
    try {
      const patchIdx = built.args.indexOf('--patch');
      expect(patchIdx).toBeGreaterThan(-1);
      const yaml = readFileSync(built.args[patchIdx + 1]!, 'utf8');
      expect(yaml).toContain('provider: "gateway"');
      expect(yaml).toContain('model: "deepseek/deepseek-flash"');
    } finally {
      built.cleanup?.();
    }
  });

  it('leaves the dsh profile default alone when no provider can be resolved', () => {
    const sentinel = dshAdapter.build(baseReq({ ...PROFILES.dsh, model: 'default' }));
    expect(sentinel.args).not.toContain('--patch');
    expect(sentinel.cleanup).toBeUndefined();

    const bare = dshAdapter.build(baseReq({ ...PROFILES.dsh, model: 'deepseek-flash' }));
    expect(bare.args).not.toContain('--patch');
    expect(bare.cleanup).toBeUndefined();
  });

  it('requires a successful terminal record from dsh and agy even on exit zero', () => {
    const lines = (...events: object[]) => events.map(event => JSON.stringify(event)).join('\n');
    const dshFinal = { type: 'final', sessionId: 'dsh-session', text: 'answer' };
    expect(dshAdapter.parse(lines({ type: 'error', message: '429 rate limit' }, dshFinal), '', 0))
      .toMatchObject({ error: 'rate_limited', sessionId: 'dsh-session' });
    expect(dshAdapter.parse(lines({ type: 'error' }, dshFinal), '', 0))
      .toMatchObject({ error: 'failed' });
    const incompleteDsh = dshAdapter.parse(lines({ type: 'text', text: 'partial' }), '', 0);
    expect(incompleteDsh).toMatchObject({ error: 'failed', diagnostic: expect.stringContaining('final') });
    expect(incompleteDsh.text).not.toContain('"type"');
    expect(dshAdapter.parse(lines(dshFinal), '', 0)).toEqual({ text: 'answer', sessionId: 'dsh-session' });

    for (const status of ['CANCELED', 'TIMEOUT', undefined]) {
      expect(agyAdapter.parse(lines({ event: 'result', result: { status, response: 'partial' } }), '', 0))
        .toMatchObject({ error: 'failed' });
    }
    expect(agyAdapter.parse(lines({ event: 'step_update', status: 'SUCCESS', response: 'partial' }), '', 0))
      .toMatchObject({ error: 'failed' });
    for (const result of [
      { event: 'result', is_error: true, result: { status: 'SUCCESS' } },
      { event: 'result', result: { status: 'SUCCESS', is_error: true, error: 'quota exceeded' } },
    ]) {
      expect(agyAdapter.parse(lines(result), '', 0)).toHaveProperty('error');
    }
    expect(agyAdapter.parse(lines({ event: 'result', result: {
      status: 'SUCCESS', conversation_id: 'agy-session', structured_output: { answer: 1 },
    } }), '', 0)).toEqual({ text: '', json: { answer: 1 }, sessionId: 'agy-session' });
  });

  it('treats codex failure events as failures even when the process exits zero', () => {
    const lines = (...events: object[]) => events.map(event => JSON.stringify(event)).join('\n');
    expect(codexAdapter.parse(lines({ type: 'turn.failed', error: { message: 'stream interrupted' } }), '', 0))
      .toMatchObject({ error: 'failed', text: 'stream interrupted' });
    expect(codexAdapter.parse(lines({ type: 'error', message: '429 rate limit' }), '', 0))
      .toMatchObject({ error: 'rate_limited' });
    expect(codexAdapter.parse(lines({ type: 'error', message: '429 rate limit' }, { type: 'turn.completed' }), '', 0))
      .toEqual({ text: '' });
    expect(codexAdapter.parse(lines(
      { type: 'thread.started', thread_id: 'codex-session' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
      { type: 'turn.completed' },
    ), '', 0)).toEqual({ text: 'ok', sessionId: 'codex-session' });
  });

  it('does not treat a typeless JSON log line as a claude result envelope', () => {
    expect(claudeAdapter.parse(JSON.stringify({ level: 'info', msg: 'starting' }), '', 0))
      .toEqual({ text: '{"level":"info","msg":"starting"}' });
    expect(claudeAdapter.parse(JSON.stringify({ result: 'ok', is_error: false }), '', 0)).toEqual({ text: 'ok' });
    expect(claudeAdapter.parse(JSON.stringify({ type: 'result', result: 'ok' }), '', 0)).toEqual({ text: 'ok' });
  });

  describe('splitStreamLines', () => {
    it('keeps the unterminated tail until the stream flushes', () => {
      expect(splitStreamLines('', 'a\nb', false, 100)).toEqual({ complete: 'a', remainder: 'b' });
      expect(splitStreamLines('b', '\nc', false, 100)).toEqual({ complete: 'b', remainder: 'c' });
      expect(splitStreamLines('b', '', true, 100)).toEqual({ complete: 'b', remainder: '' });
    });

    it('drops a line that exceeds the buffer cap instead of growing without bound', () => {
      expect(splitStreamLines('', 'x'.repeat(101), false, 100)).toEqual({ complete: '', remainder: '' });
    });
  });

  it.each(['text', 'jsonl'])('flushes the final unterminated %s fragment', async (format) => {
    const output = format === 'jsonl'
      ? [
          JSON.stringify({ type: 'final', text: 'last fragment' }),
          JSON.stringify({ type: 'text', text: 'last fragment' }),
        ].join('\n')
      : 'last fragment';
    const parse = format === 'jsonl' ? dshAdapter.parse : (stdout: string) => ({ text: stdout });
    const runner = new SubprocessRunner({ dsh: {
      capabilities: READ_ONLY_TEST_CAPS,
      build: () => ({ cmd: process.execPath, args: ['-e', 'process.stdout.write(process.argv[1])', output] }),
      parse,
      ...(format === 'jsonl' && dshAdapter.extractStreamChunk
        ? { extractStreamChunk: dshAdapter.extractStreamChunk } : {}),
    } });
    const chunks: string[] = [];
    expect(await runner.run(baseReq(PROFILES.dsh), chunk => chunks.push(chunk))).toMatchObject({ ok: true });
    expect(chunks.join('')).toBe('last fragment');
  });

  it('returns structured text and diagnostic across all 4 adapters on stdout JSON failures with empty stderr', () => {
    const dshFail = dshAdapter.parse(
      `${JSON.stringify({ type: 'error', message: "unknown option '--patch'" })}\n`,
      '',
      1,
    );
    expect(dshFail).toMatchObject({
      error: 'failed',
      text: "unknown option '--patch'",
      diagnostic: "unknown option '--patch'",
    });

    const codexFail = codexAdapter.parse(
      `${JSON.stringify({ type: 'error', message: 'model_not_found: gpt-99' })}\n`,
      '',
      1,
    );
    expect(codexFail).toMatchObject({
      error: 'failed',
      text: 'model_not_found: gpt-99',
      diagnostic: 'model_not_found: gpt-99',
    });

    const claudeFail = claudeAdapter.parse(
      `${JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, result: 'Rate limit exceeded' })}\n`,
      '',
      1,
    );
    expect(claudeFail).toMatchObject({
      error: 'rate_limited',
      text: 'Rate limit exceeded',
      diagnostic: 'Rate limit exceeded',
    });

    const agyFail = agyAdapter.parse(
      `${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED: quota exceeded' } })}\n`,
      '',
      1,
    );
    expect(agyFail).toMatchObject({
      error: 'rate_limited',
      text: 'RESOURCE_EXHAUSTED: quota exceeded',
      diagnostic: 'RESOURCE_EXHAUSTED: quota exceeded',
    });

    const agyDenied = agyAdapter.parse(
      `${JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'write_file', target: '/outside/a.txt' }],
        },
      })}\n`,
      '',
      0,
    );
    expect(agyDenied.error).toBe('failed');
    expect(agyDenied.diagnostic).toContain('Action denied in headless sandbox');
    expect(agyDenied.text).toContain('Action denied in headless sandbox');
  });

  it('preserves redacted structured stdout diagnostics into RunResult and lease finish, and falls back on empty failures', async () => {
    const finishStdoutErr = vi.fn();
    const runner = new SubprocessRunner({
      dsh: {
        ...dshAdapter,
        build: () => ({
          cmd: process.execPath,
          args: [
            '-e',
            'console.log(JSON.stringify({ type: "error", message: "unknown option --patch API_KEY=sk-secret1234567890" })); process.exit(1);',
          ],
        }),
      },
    });
    const res1 = await runner.run(
      baseReq(PROFILES.dsh, {
        reserveInvocation: () => ({ progress: () => {}, finish: finishStdoutErr }),
      }),
    );
    expect(res1.ok).toBe(false);
    expect(res1.error).toBe('failed');
    expect(res1.text).toContain('unknown option --patch');
    expect(res1.text).not.toContain('sk-secret1234567890');
    expect(res1.diagnostic).toContain('unknown option --patch');
    expect(res1.diagnostic).not.toContain('sk-secret1234567890');
    expect(finishStdoutErr).toHaveBeenCalledWith(
      'failed',
      expect.stringContaining('unknown option --patch'),
    );
    expect(finishStdoutErr.mock.lastCall?.[1]).not.toContain('sk-secret1234567890');

    const finishSilent = vi.fn();
    const silentRunner = new SubprocessRunner({
      dsh: {
        ...dshAdapter,
        build: () => ({ cmd: process.execPath, args: ['-e', 'process.exit(2)'] }),
      },
    });
    const res2 = await silentRunner.run(
      baseReq(PROFILES.dsh, {
        reserveInvocation: () => ({ progress: () => {}, finish: finishSilent }),
      }),
    );
    expect(res2.ok).toBe(false);
    expect(res2.error).toBe('failed');
    expect(res2.text.trim().length).toBeGreaterThan(0);
    expect(res2.diagnostic?.trim().length).toBeGreaterThan(0);
    expect(finishSilent).toHaveBeenCalledWith('failed', expect.stringContaining('2'));
  });

  it('passes exact Zod validation error to firstLease.finish on initial schema_invalid', async () => {
    const finishFirst = vi.fn();
    let reserveCalls = 0;
    const runner = new SubprocessRunner({
      dsh: {
        ...dshAdapter,
        build: () => ({
          cmd: process.execPath,
          args: [
            '-e',
            'console.log(JSON.stringify({ type: "final", text: "{\\"objections\\":[]}" }));',
          ],
        }),
      },
    });
    const res = await runner.run({
      ...baseReq(PROFILES.dsh),
      schema: CriticReportSchema,
      reserveInvocation: () => {
        reserveCalls += 1;
        if (reserveCalls > 1) return false; // budget exhausted before repair retry
        return { progress: () => {}, finish: finishFirst };
      },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('schema_invalid');
    expect(res.diagnostic).toContain('Schema validation failed:');
    expect(res.diagnostic).toContain('nonBlockingNotes');
    expect(finishFirst).toHaveBeenCalledWith(
      'schema_invalid',
      expect.stringContaining('nonBlockingNotes'),
    );
  });
});

it('omits an oversized streaming line as a unit and resumes at the next line', () => {
  const output: string[] = [];
  const stream = new StreamRedactionBuffer(chunk => output.push(chunk));
  stream.push('password=' + 'a'.repeat(24_000));
  stream.push('fixtureSuffix\nnext line\n');
  expect(output.join('')).not.toContain('fixtureSuffix');
  expect(output.join('')).toContain('next line\n');
});

it('cleans up a child left behind by an ordinary successful CLI exit', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ensem-runner-descendant-'));
  const runner = new SubprocessRunner({ dsh: {
    ...dshAdapter,
    build: () => ({ cmd: process.execPath, args: ['-e', `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 100)'], { stdio: 'ignore' });
      child.unref();
      console.log(JSON.stringify({ type: 'final', text: String(child.pid) }));
    `] }),
  } });
  try {
    const result = await runner.run(baseReq(PROFILES.dsh, { cwd }));
    expect(result.ok).toBe(true);
    expect(Number(result.text)).toBeGreaterThan(0);
    expect(() => process.kill(Number(result.text), 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each([false, true])('passes a filtered channel environment with workspace supervision = %s', async supervised => {
  const check = `const visible = ['ENSEM_PRIVATE_MARKER', 'GEMINI_API_KEY', 'ELECTRON_RUN_AS_NODE']
    .filter(key => process.env[key] !== undefined);
    console.log(JSON.stringify({type:'final',text:JSON.stringify(visible)}));`;
  const runner = new SubprocessRunner({ dsh: {
    ...dshAdapter, build: () => ({ cmd: process.execPath, args: ['-e', check] }),
  } });
  vi.stubEnv('ENSEM_PRIVATE_MARKER', 'test-only');
  vi.stubEnv('GEMINI_API_KEY', 'test-only');
  try {
    const result = await runner.run(baseReq(PROFILES.dsh, {
      ...(supervised ? { registerWorkspaceProcess: () => {} } : {}),
    }));
    expect(result).toMatchObject({ ok: true, text: '[]' });
  } finally { vi.unstubAllEnvs(); }
});
