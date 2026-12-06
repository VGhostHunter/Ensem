import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import {
  buildDiscoverCommand,
  discoverHostModels,
  HostModelDiscoveryCache,
  parseAgyModelsOutput,
  parseClaudeModelsOutput,
  parseCodexModelsOutput,
  parseDshModelsOutput,
} from './discover.ts';
import type { DiscoverExecutor } from './discover.ts';
import { defaultProfiles, saveProfiles } from './registry.ts';

const AGY_SAMPLE_STDOUT = [
  '\r⠋ Fetching available models...\r⠙ Fetching available models...\r',
  JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: '',
    command: {
      name: 'models',
      data: {
        models: [
          { id: 'gemini-2.5-flash-high', label: 'Gemini 2.5 Flash (High)' },
          { id: 'gemini-2.5-flash-xhigh', label: 'Gemini 2.5 Flash (XHigh)' },
          { id: 'gemini-2.5-flash-medium', label: 'Gemini 2.5 Flash (Medium)' },
          { id: 'gemini-2.5-flash-low', label: 'Gemini 2.5 Flash (Low)' },
          { id: 'gemini-2.5-pro-medium', label: 'Gemini 2.5 Pro (Medium)' },
          { id: 'gemini-2.5-pro-high', label: 'Gemini 2.5 Pro (High)' },
          { id: 'gemini-2.5-pro-low', label: 'Gemini 2.5 Pro (Low)' },
          { id: 'gemini-pro-orchestrator', label: 'Orchestrator' },
          { id: 'claude-opus-4-6-low', label: 'Claude Opus 5.5 (Low)' },
          { id: 'claude-opus-4-6-medium', label: 'Claude Opus 5.5 (Medium)' },
          { id: 'claude-opus-4-6-high', label: 'Claude Opus 5.5 (High)' },
        ],
      },
    },
  }),
].join('');

const CODEX_SAMPLE_STDOUT = [
  'WARNING: proceeding, even though we could not create PATH aliases: File exists (os error 17)',
  JSON.stringify({
    models: [
      {
        slug: 'gpt-5.3-codex',
        display_name: 'GPT-5.3-Codex',
        description: 'Fast, go-to model for coding.',
        visibility: 'list',
        model_messages: {
          instructions_template: 'If the user is not logged in, explain how to authenticate.',
        },
        supported_reasoning_levels: [
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
          { effort: 'xhigh' },
          { effort: 'max' },
          { effort: 'ultra' },
        ],
      },
      {
        slug: 'gpt-5.3-codex-mini',
        display_name: 'GPT-5.3-Codex-Mini',
        description: 'Balanced coding model.',
        visibility: 'list',
        supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
      },
      {
        slug: 'codex-auto-review',
        display_name: 'Codex Auto Review',
        visibility: 'hide',
        supported_reasoning_levels: [{ effort: 'high' }],
      },
    ],
  }),
].join('\n');

const CLAUDE_SAMPLE_STDOUT = JSON.stringify({
  type: 'control_response',
  response: {
    subtype: 'success',
    request_id: 'ensem-discover',
    response: {
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-4-6',
          displayName: 'Default (recommended)',
          description: 'Use the default model (currently Opus 5.5)',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-4-6',
          displayName: 'Opus',
          description: 'Opus 5.5 · Best for complex tasks',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'sonnet',
          resolvedModel: 'claude-sonnet-4-6',
          displayName: 'Sonnet',
          description: 'Sonnet 5.5 · Efficient for routine tasks',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'haiku',
          resolvedModel: 'claude-haiku-5-5',
          displayName: 'Haiku',
          description: 'Haiku 5.5 · Fastest',
          supportsEffort: false,
          supportedEffortLevels: ['low'],
        },
      ],
    },
  },
});

const DSH_SAMPLE_STDOUT = `# == @deepseek-ai/dsh-base
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: gateway
    model: gateway/deepseek/deepseek-flash
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      gateway:
        displayName: Gateway
        api: openai-completions
        models:
          - id: deepseek/deepseek-flash
            name: DeepSeek-Chat · DeepSeek
            contextWindow: 1048576
            reasoningEfforts:
              low: low
              high: high
          - id: gateway/alt-pro
            name: 'Alt Pro · gateway'
            contextWindow: 1024000
      gateway-responses:
        displayName: Gateway · Responses\r
        api: openai-responses
        models:
          - id: codex/gpt-5.3-codex
            name: GPT-5.3-Codex · Codex
            contextWindow: 500000
- id: tools
  name: '@deepseek-ai/dsh-tools'
`;

describe('T2.4b host model discovery and atomic profile persistence', () => {
  it('parses agy/codex/claude/dsh real-format model discovery outputs, collapses agy effort variants, and maps auth/ENOENT/error states cleanly', () => {
    const agy = parseAgyModelsOutput(AGY_SAMPLE_STDOUT, '', true);
    expect(agy.status).toBe('ok');
    expect(agy.models).toEqual([
      {
        channel: 'agy',
        model: 'gemini-2.5-flash',
        displayName: 'Gemini 2.5 Flash',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        canonicalIdentity: 'gemini-2.5-flash',
      },
      {
        channel: 'agy',
        model: 'gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        supportedEfforts: ['low', 'medium', 'high'],
        canonicalIdentity: 'gemini-2.5-pro',
      },
      {
        channel: 'agy',
        model: 'gemini-pro-orchestrator',
        displayName: 'Orchestrator',
        supportedEfforts: [],
        canonicalIdentity: 'gemini-pro-orchestrator',
      },
      {
        channel: 'agy',
        model: 'claude-opus-4-6',
        displayName: 'Claude Opus 5.5',
        supportedEfforts: ['low', 'medium', 'high'],
        canonicalIdentity: 'claude-opus',
      },
    ]);

    const codex = parseCodexModelsOutput(CODEX_SAMPLE_STDOUT, '', true);
    expect(codex.status).toBe('ok');
    expect(codex.models).toEqual([
      {
        channel: 'codex',
        model: 'gpt-5.3-codex',
        displayName: 'GPT-5.3-Codex',
        description: 'Fast, go-to model for coding.',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        canonicalIdentity: 'gpt-5.3-codex',
      },
      {
        channel: 'codex',
        model: 'gpt-5.3-codex-mini',
        displayName: 'GPT-5.3-Codex-Mini',
        description: 'Balanced coding model.',
        supportedEfforts: ['medium', 'high'],
        canonicalIdentity: 'gpt-5.3-codex-mini',
      },
    ]);

    const claude = parseClaudeModelsOutput(CLAUDE_SAMPLE_STDOUT, '', true);
    expect(claude.status).toBe('ok');
    expect(claude.models).toEqual([
      {
        channel: 'claude',
        model: 'claude-opus-4-6',
        displayName: 'Opus',
        description: 'Opus 5.5 · Best for complex tasks',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        canonicalIdentity: 'claude-opus',
      },
      {
        channel: 'claude',
        model: 'claude-sonnet-4-6',
        displayName: 'Sonnet',
        description: 'Sonnet 5.5 · Efficient for routine tasks',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        canonicalIdentity: 'claude-sonnet',
      },
      {
        channel: 'claude',
        model: 'claude-haiku-5-5',
        displayName: 'Haiku',
        description: 'Haiku 5.5 · Fastest',
        supportedEfforts: [],
        canonicalIdentity: 'claude-haiku',
      },
    ]);

    const dsh = parseDshModelsOutput(
      DSH_SAMPLE_STDOUT,
      '[1202/150433:ERROR:codesign_util.cc:149] SecCodeCheckValidity',
      true,
    );
    expect(dsh.status).toBe('ok');
    expect(dsh.models).toEqual([
      {
        channel: 'dsh',
        provider: 'gateway',
        model: 'deepseek/deepseek-flash',
        displayName: 'DeepSeek-Chat · DeepSeek',
        supportedEfforts: [],
        canonicalIdentity: 'deepseek-flash',
      },
      {
        channel: 'dsh',
        provider: 'gateway',
        model: 'gateway/alt-pro',
        displayName: 'Alt Pro · gateway',
        supportedEfforts: [],
        canonicalIdentity: 'alt-pro',
      },
      {
        channel: 'dsh',
        provider: 'gateway-responses',
        model: 'codex/gpt-5.3-codex',
        displayName: 'GPT-5.3-Codex · Codex',
        supportedEfforts: [],
        canonicalIdentity: 'gpt-5.3-codex',
      },
    ]);

    // Auth failure, missing credential, and command specs
    expect(parseAgyModelsOutput('', 'Authentication required. Please visit the URL to log in', false).status).toBe(
      'not_logged_in',
    );
    expect(parseCodexModelsOutput('', '401 Unauthorized', false).status).toBe('not_logged_in');
    expect(parseClaudeModelsOutput('Not logged in · Please run /login', '', false).status).toBe('not_logged_in');
    expect(parseDshModelsOutput('', 'MISSING_CREDENTIAL: no API key for provider', false).status).toBe(
      'not_logged_in',
    );

    // Verify command specs never use shell wrappers and inject headless env for agy/claude
    expect(buildDiscoverCommand('agy').env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    expect(buildDiscoverCommand('claude').env).toMatchObject({ CLAUDE_CODE_SESSION_ATTENDED: '0' });
    expect(buildDiscoverCommand('claude').stdin).toContain('"subtype":"initialize"');

    // Claude discovery suppresses user MCP servers via --strict-mcp-config unless enterprise managed-mcp.json exists
    const mcpDir = mkdtempSync(join(tmpdir(), 'ensem-discover-mcp-'));
    try {
      const missingManaged = join(mcpDir, 'absent-managed-mcp.json');
      const presentManaged = join(mcpDir, 'managed-mcp.json');
      writeFileSync(presentManaged, '{"mcpServers":{}}');

      expect(buildDiscoverCommand('claude', { claudeManagedMcpPath: missingManaged }).args).toContain(
        '--strict-mcp-config',
      );
      expect(buildDiscoverCommand('claude', { claudeManagedMcpPath: presentManaged }).args).not.toContain(
        '--strict-mcp-config',
      );
    } finally {
      rmSync(mcpDir, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent discovery calls with TTL cache, maps ENOENT to not_installed, and respects force refresh', async () => {
    const calls: string[] = [];
    const exec: DiscoverExecutor = async (spec) => {
      calls.push(spec.cmd);
      await new Promise((r) => setTimeout(r, 15));
      if (spec.cmd === 'agy') return { ok: true, stdout: AGY_SAMPLE_STDOUT, stderr: '' };
      if (spec.cmd === 'codex') return { ok: true, stdout: CODEX_SAMPLE_STDOUT, stderr: '' };
      if (spec.cmd === 'claude') return { ok: false, stdout: '', stderr: '', enoent: true };
      return { ok: true, stdout: DSH_SAMPLE_STDOUT, stderr: '' };
    };

    const cache = new HostModelDiscoveryCache({ exec, ttlMs: 60_000 });
    const [first, second] = await Promise.all([cache.discover(), cache.discover()]);
    expect(calls.sort()).toEqual(['agy', 'claude', 'codex', 'dsh']);
    expect(first.channels.find((c) => c.channel === 'claude')?.status).toBe('not_installed');
    expect(second.models.length).toBe(first.models.length);
    // Cross-channel shared canonicalIdentity (claude-opus via agy, gpt-5.3-codex via codex & dsh)
    expect(first.models.filter((m) => m.canonicalIdentity === 'gpt-5.3-codex').map((m) => m.channel)).toEqual([
      'codex',
      'dsh',
    ]);

    // Subsequent call within TTL hits cache without re-running CLIs
    const third = await cache.discover({ channels: ['agy', 'codex'] });
    expect(calls.length).toBe(4);
    expect(third.channels.map((c) => c.channel)).toEqual(['agy', 'codex']);

    // Force refresh re-executes only requested channels
    await cache.discover({ channels: ['agy'], force: true });
    expect(calls.length).toBe(5);
    expect(calls[4]).toBe('agy');

    // Direct helper works for subset
    const direct = await discoverHostModels({ channels: ['codex'], exec });
    expect(direct.channels).toHaveLength(1);
    expect(direct.models.map((m) => m.model)).toEqual(['gpt-5.3-codex', 'gpt-5.3-codex-mini']);
  });

  it('saveProfiles validates unique ids and channel rules, writes atomically to models.json, and round-trips through defaultProfiles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-save-profiles-'));
    try {
      const cfgPath = join(dir, 'nested', 'models.json');
      const profiles: ModelProfile[] = [
        {
          id: 'claude-opus',
          channel: 'claude',
          model: 'claude-opus-4-6',
          reasoningEffort: 'high',
          strengths: ['design', 'review'],
          costTier: 3,
          speedTier: 2,
        },
        {
          id: 'gpt-sol',
          channel: 'codex',
          model: 'gpt-5.3-codex',
          reasoningEffort: 'medium',
          strengths: ['code', 'test'],
          costTier: 2,
          speedTier: 3,
        },
      ];
      const saved = saveProfiles(profiles, cfgPath);
      expect(saved).toEqual(profiles);
      expect(defaultProfiles(cfgPath)).toEqual(profiles);

      // Duplicate IDs rejected without corrupting existing models.json
      const rawBefore = readFileSync(cfgPath, 'utf8');
      expect(() =>
        saveProfiles([profiles[0]!, { ...profiles[1]!, id: 'claude-opus' }], cfgPath),
      ).toThrow(/duplicate/i);
      expect(readFileSync(cfgPath, 'utf8')).toBe(rawBefore);

      // Structural channel rule (dsh + reasoningEffort) rejected
      expect(() =>
        saveProfiles(
          [
            {
              id: 'bad-dsh',
              channel: 'dsh',
              model: 'deepseek/deepseek-flash',
              reasoningEffort: 'low',
              strengths: ['chore'],
              costTier: 1,
              speedTier: 3,
            },
          ],
          cfgPath,
        ),
      ).toThrow(/reasoningEffort/i);
      expect(readFileSync(cfgPath, 'utf8')).toBe(rawBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
