import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DraftReviewSchema, formatChatReadScope } from '@ensem/shared';
import type { Channel, ModelProfile } from '@ensem/shared';
import { defaultAdapters, SubprocessRunner } from './runner.ts';

const CHAT_PROFILES: Record<Channel, ModelProfile> = {
  claude: {
    id: 'claude-native',
    channel: 'claude',
    model: 'claude-sonnet-4-6',
    strengths: ['design'],
    costTier: 2,
    speedTier: 2,
  },
  agy: {
    id: 'agy-pro',
    channel: 'agy',
    model: 'gemini-2.5-pro-medium',
    strengths: ['research'],
    costTier: 1,
    speedTier: 2,
  },
  codex: {
    id: 'codex-std',
    channel: 'codex',
    model: 'gpt-5.3-codex',
    strengths: ['code'],
    costTier: 2,
    speedTier: 2,
  },
  dsh: {
    id: 'dsh-flash',
    channel: 'dsh',
    model: 'gateway/deepseek/deepseek-flash',
    strengths: ['chore'],
    costTier: 1,
    speedTier: 3,
  },
};

describe('T2.3 per-channel group chat isolation capabilities & session paths', () => {
  it('declares per-channel chatSandboxCapability consistently across fresh run, resume, and fallback rebuild and rejects non-strict channels when strictNoToolsOnly is set', async () => {
    const adapters = defaultAdapters();
    const runner = new SubprocessRunner();

    // 1. Static capability & read-scope declarations
    expect(runner.chatIsolation('claude')).toEqual({
      chatSandboxCapability: 'strict-no-tools',
      chatReadScope: 'no-tool-reads',
      readScopeLabel: formatChatReadScope('no-tool-reads'),
    });
    expect(runner.chatIsolation('agy')).toEqual({
      chatSandboxCapability: 'strict-no-tools',
      chatReadScope: 'no-tool-reads',
      readScopeLabel: formatChatReadScope('no-tool-reads'),
    });
    expect(runner.chatIsolation('codex')).toEqual({
      chatSandboxCapability: 'read-only-tools',
      chatReadScope: 'broader',
      readScopeLabel: formatChatReadScope('broader'),
    });
    expect(runner.chatIsolation('dsh')).toEqual({
      chatSandboxCapability: 'read-only-tools',
      chatReadScope: 'broader',
      readScopeLabel: formatChatReadScope('broader'),
    });

    expect(formatChatReadScope('unverified')).toBe('读取范围未验证');
    expect(formatChatReadScope('no-tool-reads')).toContain('无工具');
    expect(formatChatReadScope('broader')).toContain('目录外');

    expect(runner.canUseInChat('claude', { strictNoToolsOnly: true })).toBe(true);
    expect(runner.canUseInChat('agy', { strictNoToolsOnly: true })).toBe(true);
    expect(runner.canUseInChat('codex', { strictNoToolsOnly: true })).toBe(false);
    expect(runner.canUseInChat('dsh', { strictNoToolsOnly: true })).toBe(false);
    expect(runner.canUseInChat('codex', { strictNoToolsOnly: false })).toBe(true);
    expect(runner.canUseInChat('dsh', { strictNoToolsOnly: false })).toBe(true);

    // 2. Verify CLI args across all 3 session paths (fresh, resume, fallback rebuild) with persistSession: true
    const threadDir = mkdtempSync(join(tmpdir(), 'ensem-chat-dir-'));
    try {
      const paths = [
        { label: 'fresh', prompt: 'Hello team', resumeSessionId: undefined },
        { label: 'resume', prompt: 'Incremental delta', resumeSessionId: 'sess-12345' },
        { label: 'rebuild', prompt: '[Summary]\n...\n[Latest]\nContinue', resumeSessionId: undefined },
      ] as const;

      for (const pathCase of paths) {
        // claude: strict --tools '' on all 3 paths, NO --no-session-persistence when persistSession: true
        const claudeBuilt = adapters.claude.build({
          profile: CHAT_PROFILES.claude,
          prompt: pathCase.prompt,
          cwd: threadDir,
          timeoutMs: 30_000,
          sandbox: 'none',
          persistSession: true,
          ...(pathCase.resumeSessionId ? { resumeSessionId: pathCase.resumeSessionId } : {}),
        });
        expect(claudeBuilt.args).toContain('--tools');
        expect(claudeBuilt.args[claudeBuilt.args.indexOf('--tools') + 1]).toBe('');
        expect(claudeBuilt.args).not.toContain('--no-session-persistence');
        if (pathCase.resumeSessionId) {
          expect(claudeBuilt.args).toContain('--resume');
        }
        claudeBuilt.cleanup?.();

        // agy: strict permissions.deny blocking read/write/command/url/mcp on all 3 paths
        const agyBuilt = adapters.agy.build({
          profile: CHAT_PROFILES.agy,
          prompt: pathCase.prompt,
          cwd: threadDir,
          timeoutMs: 30_000,
          sandbox: 'none',
          persistSession: true,
          ...(pathCase.resumeSessionId ? { resumeSessionId: pathCase.resumeSessionId } : {}),
        });
        expect(agyBuilt.args).toContain('--sandbox');
        const agySettings = JSON.parse(agyBuilt.args[agyBuilt.args.indexOf('--settings') + 1]!) as {
          permissions?: { deny?: string[] };
        };
        expect(agySettings.permissions?.deny).toEqual(
          expect.arrayContaining(['write_file(*)', 'read_file(*)', 'command(*)', 'mcp(*)']),
        );
        if (pathCase.resumeSessionId) {
          expect(agyBuilt.args).toContain('--conversation');
        }
        agyBuilt.cleanup?.();

        // codex: read-only + approval_policy="never" + --skip-git-repo-check on all 3 paths, NO --ephemeral when persistSession: true
        const codexBuilt = adapters.codex.build({
          profile: CHAT_PROFILES.codex,
          prompt: pathCase.prompt,
          cwd: threadDir,
          timeoutMs: 30_000,
          sandbox: 'none',
          persistSession: true,
          schema: DraftReviewSchema,
          ...(pathCase.resumeSessionId ? { resumeSessionId: pathCase.resumeSessionId } : {}),
        });
        expect(codexBuilt.args).toContain('--skip-git-repo-check');
        expect(codexBuilt.args).not.toContain('--ephemeral');
        expect(codexBuilt.args).toContain('approval_policy="never"');
        if (pathCase.resumeSessionId) {
          expect(codexBuilt.args).toContain('sandbox_mode="read-only"');
        } else {
          expect(codexBuilt.args[codexBuilt.args.indexOf('-s') + 1]).toBe('read-only');
        }
        codexBuilt.cleanup?.();

        // dsh: --permission-mode read-only --approval-policy never on all 3 paths
        const dshBuilt = adapters.dsh.build({
          profile: CHAT_PROFILES.dsh,
          prompt: pathCase.prompt,
          cwd: threadDir,
          timeoutMs: 30_000,
          sandbox: 'none',
          persistSession: true,
          ...(pathCase.resumeSessionId ? { resumeSessionId: pathCase.resumeSessionId } : {}),
        });
        expect(dshBuilt.args[dshBuilt.args.indexOf('--permission-mode') + 1]).toBe('read-only');
        expect(dshBuilt.args[dshBuilt.args.indexOf('--approval-policy') + 1]).toBe('never');
        if (pathCase.resumeSessionId) {
          expect(dshBuilt.args).toContain('--session-id');
        }
        dshBuilt.cleanup?.();
      }

      // Ephemeral default remains intact when persistSession is NOT set
      const ephemeralClaude = adapters.claude.build({
        profile: CHAT_PROFILES.claude,
        prompt: 'One-shot',
        cwd: threadDir,
        timeoutMs: 10_000,
        sandbox: 'none',
      });
      expect(ephemeralClaude.args).toContain('--no-session-persistence');

      const ephemeralCodex = adapters.codex.build({
        profile: CHAT_PROFILES.codex,
        prompt: 'One-shot',
        cwd: threadDir,
        timeoutMs: 10_000,
        sandbox: 'none',
      });
      expect(ephemeralCodex.args).toContain('--ephemeral');

      // 3. SubprocessRunner rejects non-strict channels BEFORE reserving budget when strictNoToolsOnly is true
      let reservedCount = 0;
      for (const nonStrict of [CHAT_PROFILES.codex, CHAT_PROFILES.dsh]) {
        const denied = await runner.run({
          profile: nonStrict,
          prompt: 'Secret brainstorm',
          cwd: threadDir,
          timeoutMs: 5_000,
          sandbox: 'none',
          persistSession: true,
          strictNoToolsOnly: true,
          reserveInvocation: () => {
            reservedCount += 1;
            return true;
          },
        });
        expect(denied.ok).toBe(false);
        expect(denied.error).toBe('failed');
        expect(denied.invocations).toBe(0);
      }
      expect(reservedCount).toBe(0);

      // And allows strict-no-tools channels through to adapter execution (tested with mock script)
      const echoScript = join(threadDir, 'mock-strict.mjs');
      writeFileSync(
        echoScript,
        'process.stdout.write(JSON.stringify({ session_id: "s-strict-1", result: "strict ok" }));\n',
      );
      const mockedRunner = new SubprocessRunner({
        claude: {
          ...adapters.claude,
          build: (req) => {
            const orig = adapters.claude.build(req);
            return { ...orig, cmd: process.execPath, args: [echoScript] };
          },
        },
      });
      const allowed = await mockedRunner.run({
        profile: CHAT_PROFILES.claude,
        prompt: 'Secret brainstorm',
        cwd: threadDir,
        timeoutMs: 5_000,
        sandbox: 'none',
        persistSession: true,
        strictNoToolsOnly: true,
        reserveInvocation: () => {
          reservedCount += 1;
          return true;
        },
      });
      expect(allowed.ok).toBe(true);
      expect(allowed.sessionId).toBe('s-strict-1');
      expect(reservedCount).toBe(1);
    } finally {
      rmSync(threadDir, { recursive: true, force: true });
    }
  });
});
