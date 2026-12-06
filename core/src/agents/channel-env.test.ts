import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  CLAUDE_MANAGED_MCP_PATH,
  claudeAdapter,
  claudeStrictMcpFlags,
  createClaudeAdapter,
} from './channels/claude.ts';
import { channelEnvironment } from './channel-env.ts';

it('copies only the selected channel credentials, forwards macOS Keychain session vars, and keeps the daemon loopback out of the proxy', () => {
  const parent = {
    PATH: '/bin', HOME: '/fixture', ENSEM_PRIVATE_MARKER: 'fixture', ELECTRON_RUN_AS_NODE: '1',
    SECURITYSESSIONID: '186a5', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x0',
    GEMINI_API_KEY: 'fixture-gemini', GOOGLE_APPLICATION_CREDENTIALS: 'fixture-gcp',
    ANTHROPIC_API_KEY: 'fixture-anthropic', CODEX_HOME: '/fixture/codex',
    HTTPS_PROXY: 'http://127.0.0.1:9000', NO_PROXY: 'example.test',
  };
  const agy = channelEnvironment('agy', parent, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  expect(agy).toEqual({
    PATH: '/bin', HOME: '/fixture',
    SECURITYSESSIONID: '186a5', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x0',
    HTTPS_PROXY: parent.HTTPS_PROXY, https_proxy: parent.HTTPS_PROXY,
    NO_PROXY: 'example.test,127.0.0.1,localhost,::1', no_proxy: 'example.test,127.0.0.1,localhost,::1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  });
  const claude = channelEnvironment('claude', parent);
  expect(claude.ANTHROPIC_API_KEY).toBe(parent.ANTHROPIC_API_KEY);
  expect(claude.SECURITYSESSIONID).toBe('186a5');
  expect(claude.__CF_USER_TEXT_ENCODING).toBe('0x1F5:0x0:0x0');
  expect(claude.CODEX_HOME).toBeUndefined();
  expect(channelEnvironment('codex', parent).CODEX_HOME).toBe(parent.CODEX_HOME);
  expect(channelEnvironment('codex', parent).SECURITYSESSIONID).toBe('186a5');
  expect(channelEnvironment('dsh', parent)).not.toHaveProperty('ANTHROPIC_API_KEY');
  expect(channelEnvironment('dsh', parent).SECURITYSESSIONID).toBe('186a5');
});

it('keeps Claude user authentication while excluding project settings and automatic memory, and toggles --strict-mcp-config based on managed-mcp.json', () => {
  expect(CLAUDE_MANAGED_MCP_PATH).toBe('/Library/Application Support/ClaudeCode/managed-mcp.json');

  const invocation = claudeAdapter.build({
    profile: { id: 'test', channel: 'claude', model: 'fixture', strengths: [], costTier: 1, speedTier: 1 },
    prompt: 'fixture', cwd: '/fixture', sandbox: 'none', timeoutMs: 1000,
  });
  const { args, env } = invocation;
  expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
  expect(args[args.indexOf('--tools') + 1]).toBe('');
  expect(args).toEqual(expect.arrayContaining(['--disable-slash-commands', '--no-chrome']));
  expect(env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  expect(JSON.parse(args[args.indexOf('--settings') + 1]!))
    .toMatchObject({ disableAllHooks: true, autoMemoryEnabled: false });

  const dir = mkdtempSync(join(tmpdir(), 'ensem-managed-mcp-'));
  try {
    const missingManaged = join(dir, 'nonexistent-managed-mcp.json');
    const presentManaged = join(dir, 'managed-mcp.json');
    writeFileSync(presentManaged, '{"mcpServers":{}}');

    expect(claudeStrictMcpFlags(missingManaged)).toEqual(['--strict-mcp-config']);
    expect(claudeStrictMcpFlags(presentManaged)).toEqual([]);

    const unmanagedBuild = createClaudeAdapter({ managedMcpPath: missingManaged }).build({
      profile: { id: 'test', channel: 'claude', model: 'fixture', strengths: [], costTier: 1, speedTier: 1 },
      prompt: 'fixture', cwd: '/fixture', sandbox: 'read-only', timeoutMs: 1000,
    });
    expect(unmanagedBuild.args).toContain('--strict-mcp-config');

    const managedBuild = createClaudeAdapter({ managedMcpPath: presentManaged }).build({
      profile: { id: 'test', channel: 'claude', model: 'fixture', strengths: [], costTier: 1, speedTier: 1 },
      prompt: 'fixture', cwd: '/fixture', sandbox: 'read-only', timeoutMs: 1000,
    });
    expect(managedBuild.args).not.toContain('--strict-mcp-config');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
