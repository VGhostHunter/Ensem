import { spawn } from 'node:child_process';
import { channelEnvironment } from '../agents/channel-env.ts';
import {
  ALL_CHANNELS,
  stripAgyEffortSuffix,
} from '@ensem/shared';
import type {
  Channel,
  ChannelDiscoveryResult,
  DiscoveredModel,
  ModelDiscoverySnapshot,
  ReasoningEffort,
} from '@ensem/shared';
import { AGY_HEADLESS_ENV } from '../agents/channels/agy.ts';
import {
  CLAUDE_HEADLESS_ENV,
  CLAUDE_HEADLESS_SETTINGS,
  CLAUDE_NO_TOOLS_FLAGS,
  claudeStrictMcpFlags,
} from '../agents/channels/claude.ts';
import { canonicalModelIdentityFromRaw } from './select.ts';

const EFFORT_ORDER: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
const EFFORT_SET = new Set<string>(EFFORT_ORDER);

const DEFAULT_DISCOVER_TIMEOUT_MS = 15_000;
const AGY_DISCOVER_TIMEOUT_MS = 20_000;
const DEFAULT_DISCOVERY_CACHE_TTL_MS = 5 * 60_000;

const AGY_AUTH_RE =
  /authentication required|authentication failed|please visit the url to log in|please sign in|not logged in|unauthenticated|\b401\b/i;
const CODEX_AUTH_RE =
  /\b401\b\s*unauthorized|missing bearer|not logged in|authentication failed|please log in|unauthenticated/i;
const CLAUDE_AUTH_RE =
  /not logged in|please run \/login|authentication required|unauthenticated|\b401\b/i;
const DSH_AUTH_RE =
  /missing_credential|no api key for provider|not logged in|unauthorized|\b401\b/i;

export interface DiscoverCommandSpec {
  cmd: Channel;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface DiscoverExecOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
  enoent?: boolean;
}

export type DiscoverExecutor = (spec: DiscoverCommandSpec) => Promise<DiscoverExecOutput>;

export function buildDiscoverCommand(
  channel: Channel,
  opts?: { claudeManagedMcpPath?: string },
): DiscoverCommandSpec {
  switch (channel) {
    case 'agy':
      return {
        cmd: 'agy',
        args: ['--output-format', 'json', 'models'],
        env: { ...AGY_HEADLESS_ENV },
        timeoutMs: AGY_DISCOVER_TIMEOUT_MS,
      };
    case 'codex':
      return {
        cmd: 'codex',
        args: ['debug', 'models'],
        timeoutMs: DEFAULT_DISCOVER_TIMEOUT_MS,
      };
    case 'claude':
      return {
        cmd: 'claude',
        args: [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          ...claudeStrictMcpFlags(opts?.claudeManagedMcpPath),
          ...CLAUDE_NO_TOOLS_FLAGS,
          '--no-session-persistence',
          '--settings',
          JSON.stringify(CLAUDE_HEADLESS_SETTINGS),
        ],
        stdin: `${JSON.stringify({
          type: 'control_request',
          request_id: 'ensem-discover',
          request: { subtype: 'initialize' },
        })}\n`,
        env: { ...CLAUDE_HEADLESS_ENV },
        timeoutMs: DEFAULT_DISCOVER_TIMEOUT_MS,
      };
    case 'dsh':
      return {
        cmd: 'dsh',
        args: ['--profile', 'headless', '--dump-config'],
        timeoutMs: DEFAULT_DISCOVER_TIMEOUT_MS,
      };
  }
}

export const defaultExecDiscover: DiscoverExecutor = (spec) =>
  new Promise((resolve) => {
    const child = spawn(spec.cmd, spec.args, {
      env: channelEnvironment(spec.cmd, process.env, spec.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (out: DiscoverExecOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(out);
    };

    const timeoutMs = spec.timeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS;
    const timeoutTimer = setTimeout(() => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 1_000);
      finish({ ok: false, stdout, stderr: `${stderr}\nDiscovery timed out after ${timeoutMs}ms`.trim() });
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.once('error', (err) => {
      const enoent = (err as NodeJS.ErrnoException).code === 'ENOENT';
      finish({ ok: false, stdout, stderr: err.message, ...(enoent ? { enoent: true } : {}) });
    });

    child.once('close', (code) => {
      finish({ ok: code === 0, stdout, stderr });
    });

    if (spec.stdin !== undefined) {
      child.stdin.write(spec.stdin);
    }
    child.stdin.end();
  });

function normalizeEfforts(raw: readonly unknown[]): ReasoningEffort[] {
  const present = new Set<ReasoningEffort>();
  for (const item of raw) {
    if (typeof item === 'string') {
      const lower = item.trim().toLowerCase();
      if (EFFORT_SET.has(lower)) {
        present.add(lower as ReasoningEffort);
      }
    }
  }
  return EFFORT_ORDER.filter((e) => present.has(e));
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;

  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to line-by-line scan for NDJSON or mixed console output.
  }

  for (const line of trimmed.slice(start).split(/\r?\n/)) {
    const idx = line.indexOf('{');
    if (idx < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(idx));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore non-JSON diagnostic line.
    }
  }
  return undefined;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function parseAgyModelsOutput(
  stdout: string,
  stderr: string,
  ok: boolean,
): ChannelDiscoveryResult {
  const combined = `${stdout}\n${stderr}`.trim();
  if (AGY_AUTH_RE.test(combined)) {
    return { channel: 'agy', status: 'not_logged_in', models: [], error: 'Authentication required' };
  }

  const obj = extractFirstJsonObject(stdout) ?? extractFirstJsonObject(combined);
  if (!obj) {
    return {
      channel: 'agy',
      status: 'error',
      models: [],
      error: combined || 'Empty response from agy models',
    };
  }

  const status = typeof obj.status === 'string' ? obj.status : undefined;
  if (obj.is_error === true || (status !== undefined && status !== 'SUCCESS')) {
    const errText =
      (typeof obj.error === 'string' && obj.error) ||
      (typeof obj.response === 'string' && obj.response) ||
      combined;
    return {
      channel: 'agy',
      status: AGY_AUTH_RE.test(errText) ? 'not_logged_in' : 'error',
      models: [],
      error: errText || 'agy models returned an error',
    };
  }

  const cmd = obj.command as Record<string, unknown> | undefined;
  const data = cmd?.data as Record<string, unknown> | undefined;
  const rawList = Array.isArray(data?.models) ? data.models : [];

  const entries: Array<{ id: string; label: string }> = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : id;
    entries.push({ id, label });
  }

  // Fallback to TSV response text if command.data.models is absent
  if (entries.length === 0 && typeof obj.response === 'string' && obj.response.trim()) {
    for (const line of obj.response.split(/\r?\n/)) {
      const [idRaw, labelRaw] = line.split('\t');
      const id = idRaw?.trim() ?? '';
      if (!id) continue;
      entries.push({ id, label: labelRaw?.trim() || id });
    }
  }

  if (entries.length === 0 && !ok) {
    return { channel: 'agy', status: 'error', models: [], error: combined || 'agy models failed' };
  }

  const byBase = new Map<string, { displayName: string; efforts: Set<ReasoningEffort> }>();
  for (const { id, label } of entries) {
    const base = stripAgyEffortSuffix(id);
    const hasSuffix = base !== id;
    const suffixMatch = /-(low|medium|high|xhigh)$/i.exec(id);
    const cleanLabel = hasSuffix
      ? label.replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/i, '').trim() || base
      : label;

    let group = byBase.get(base);
    if (!group) {
      group = { displayName: cleanLabel, efforts: new Set() };
      byBase.set(base, group);
    }
    if (suffixMatch?.[1]) {
      const eff = suffixMatch[1].toLowerCase() as ReasoningEffort;
      if (!/orchestrator/i.test(base)) {
        group.efforts.add(eff);
      }
    }
  }

  const models: DiscoveredModel[] = [];
  for (const [model, group] of byBase) {
    models.push({
      channel: 'agy',
      model,
      displayName: group.displayName,
      supportedEfforts: EFFORT_ORDER.filter((e) => group.efforts.has(e)),
      canonicalIdentity: canonicalModelIdentityFromRaw(model),
    });
  }

  return { channel: 'agy', status: 'ok', models };
}

export function parseCodexModelsOutput(
  stdout: string,
  stderr: string,
  ok: boolean,
): ChannelDiscoveryResult {
  const combined = `${stdout}\n${stderr}`.trim();
  if (CODEX_AUTH_RE.test(stderr)) {
    return { channel: 'codex', status: 'not_logged_in', models: [], error: 'Authentication required' };
  }

  const obj = extractFirstJsonObject(stdout) ?? extractFirstJsonObject(combined);
  if (!obj || !Array.isArray(obj.models)) {
    if (CODEX_AUTH_RE.test(combined)) {
      return { channel: 'codex', status: 'not_logged_in', models: [], error: 'Authentication required' };
    }
    return {
      channel: 'codex',
      status: 'error',
      models: [],
      error: combined || (ok ? 'Invalid JSON catalog from codex debug models' : 'codex debug models failed'),
    };
  }

  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const item of obj.models) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.visibility === 'hide') continue;
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const displayName =
      typeof rec.display_name === 'string' && rec.display_name.trim()
        ? rec.display_name.trim()
        : slug;
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    const rawLevels = Array.isArray(rec.supported_reasoning_levels)
      ? rec.supported_reasoning_levels.map((lvl) =>
          lvl && typeof lvl === 'object' ? (lvl as Record<string, unknown>).effort : undefined,
        )
      : [];

    models.push({
      channel: 'codex',
      model: slug,
      displayName,
      ...(description !== undefined ? { description } : {}),
      supportedEfforts: normalizeEfforts(rawLevels),
      canonicalIdentity: canonicalModelIdentityFromRaw(slug),
    });
  }

  return { channel: 'codex', status: 'ok', models };
}

export function parseClaudeModelsOutput(
  stdout: string,
  stderr: string,
  ok: boolean,
): ChannelDiscoveryResult {
  const combined = `${stdout}\n${stderr}`.trim();
  if (CLAUDE_AUTH_RE.test(stderr)) {
    return { channel: 'claude', status: 'not_logged_in', models: [], error: 'Not logged in' };
  }

  let rawModels: unknown[] | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const ev = JSON.parse(trimmed) as Record<string, unknown>;
      if (ev.type === 'control_response') {
        const outer = ev.response as Record<string, unknown> | undefined;
        const inner = outer?.response as Record<string, unknown> | undefined;
        if (Array.isArray(inner?.models)) {
          rawModels = inner.models;
          break;
        }
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }

  if (!rawModels) {
    if (CLAUDE_AUTH_RE.test(combined)) {
      return { channel: 'claude', status: 'not_logged_in', models: [], error: 'Not logged in' };
    }
    return {
      channel: 'claude',
      status: 'error',
      models: [],
      error: combined || (ok ? 'No models returned by claude initialize' : 'claude initialize failed'),
    };
  }

  // Prefer concrete aliases (opus/sonnet/haiku/fable) over the generic "default" alias when resolvedModel matches.
  const ordered = [
    ...rawModels.filter(
      (m) => m && typeof m === 'object' && (m as Record<string, unknown>).value !== 'default',
    ),
    ...rawModels.filter(
      (m) => m && typeof m === 'object' && (m as Record<string, unknown>).value === 'default',
    ),
  ];

  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const item of ordered) {
    const rec = item as Record<string, unknown>;
    const resolved =
      typeof rec.resolvedModel === 'string' && rec.resolvedModel.trim()
        ? rec.resolvedModel.trim()
        : typeof rec.value === 'string'
          ? rec.value.trim()
          : '';
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);

    const displayName =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : resolved;
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    const supportsEffort = rec.supportsEffort !== false;
    const supportedEfforts =
      supportsEffort && Array.isArray(rec.supportedEffortLevels)
        ? normalizeEfforts(rec.supportedEffortLevels)
        : [];

    models.push({
      channel: 'claude',
      model: resolved,
      displayName,
      ...(description !== undefined ? { description } : {}),
      supportedEfforts,
      canonicalIdentity: canonicalModelIdentityFromRaw(resolved),
    });
  }

  return { channel: 'claude', status: 'ok', models };
}

export function parseDshModelsOutput(
  stdout: string,
  stderr: string,
  ok: boolean,
): ChannelDiscoveryResult {
  const combined = `${stdout}\n${stderr}`.trim();
  if (DSH_AUTH_RE.test(stderr)) {
    return { channel: 'dsh', status: 'not_logged_in', models: [], error: 'Missing credentials' };
  }
  if (!ok && !stdout.trim()) {
    return {
      channel: 'dsh',
      status: DSH_AUTH_RE.test(combined) ? 'not_logged_in' : 'error',
      models: [],
      error: combined || 'dsh dump-config failed',
    };
  }

  const lines = stdout.replace(/\r\n?/g, '\n').split('\n');
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();

  let section: 'none' | 'llm-pi-ai' | 'agent-default-model' = 'none';
  let inProviders = false;
  let currentProvider: string | undefined;
  let inModelsList = false;
  let currentModel: { id: string; name?: string } | undefined;

  let defaultProvider: string | undefined;
  let defaultModel: string | undefined;

  const flushModel = () => {
    if (!currentModel || !currentModel.id) return;
    const key = `${currentProvider ?? ''}\0${currentModel.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      models.push({
        channel: 'dsh',
        ...(currentProvider ? { provider: currentProvider } : {}),
        model: currentModel.id,
        displayName: currentModel.name || currentModel.id,
        supportedEfforts: [],
        canonicalIdentity: canonicalModelIdentityFromRaw(currentModel.id),
      });
    }
    currentModel = undefined;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Top-level YAML list entry (0 indent): "- id: <block>"
    const topMatch = /^- id:\s*(.+)$/.exec(rawLine);
    if (topMatch) {
      flushModel();
      inProviders = false;
      inModelsList = false;
      currentProvider = undefined;
      const blockId = unquoteYamlScalar(topMatch[1]!);
      if (blockId === 'llm-pi-ai') section = 'llm-pi-ai';
      else if (blockId === 'agent-default-model') section = 'agent-default-model';
      else section = 'none';
      continue;
    }

    if (section === 'agent-default-model') {
      const provMatch = /^\s{4}provider:\s*(.+)$/.exec(rawLine);
      if (provMatch) defaultProvider = unquoteYamlScalar(provMatch[1]!);
      const modMatch = /^\s{4}model:\s*(.+)$/.exec(rawLine);
      if (modMatch) defaultModel = unquoteYamlScalar(modMatch[1]!);
      continue;
    }

    if (section !== 'llm-pi-ai') continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 4 && trimmed === 'providers:') {
      inProviders = true;
      continue;
    }
    if (!inProviders) continue;

    if (indent <= 4) {
      flushModel();
      inProviders = false;
      inModelsList = false;
      currentProvider = undefined;
      continue;
    }

    if (indent === 6 && trimmed.endsWith(':')) {
      flushModel();
      currentProvider = unquoteYamlScalar(trimmed.slice(0, -1));
      inModelsList = false;
      continue;
    }

    if (indent === 8 && trimmed === 'models:') {
      flushModel();
      inModelsList = true;
      continue;
    }

    if (indent === 8) {
      flushModel();
      inModelsList = false;
      continue;
    }

    if (!inModelsList) continue;

    const modelIdMatch = /^\s{10}-\s+id:\s*(.+)$/.exec(rawLine);
    if (modelIdMatch) {
      flushModel();
      currentModel = { id: unquoteYamlScalar(modelIdMatch[1]!) };
      continue;
    }
    if (currentModel) {
      const nameMatch = /^\s{12}name:\s*(.+)$/.exec(rawLine);
      if (nameMatch) {
        currentModel.name = unquoteYamlScalar(nameMatch[1]!);
      }
    }
  }
  flushModel();

  if (models.length === 0 && defaultModel) {
    models.push({
      channel: 'dsh',
      ...(defaultProvider ? { provider: defaultProvider } : {}),
      model: defaultModel,
      displayName: defaultModel,
      supportedEfforts: [],
      canonicalIdentity: canonicalModelIdentityFromRaw(defaultModel),
    });
  }

  if (models.length === 0 && !ok) {
    return { channel: 'dsh', status: 'error', models: [], error: combined || 'dsh dump-config failed' };
  }

  return { channel: 'dsh', status: 'ok', models };
}

function parseChannelDiscovery(
  channel: Channel,
  res: DiscoverExecOutput,
): ChannelDiscoveryResult {
  if (res.enoent) {
    return { channel, status: 'not_installed', models: [] };
  }
  switch (channel) {
    case 'agy':
      return parseAgyModelsOutput(res.stdout, res.stderr, res.ok);
    case 'codex':
      return parseCodexModelsOutput(res.stdout, res.stderr, res.ok);
    case 'claude':
      return parseClaudeModelsOutput(res.stdout, res.stderr, res.ok);
    case 'dsh':
      return parseDshModelsOutput(res.stdout, res.stderr, res.ok);
  }
}

export async function discoverHostModels(opts?: {
  channels?: readonly Channel[];
  exec?: DiscoverExecutor;
  now?: number;
}): Promise<ModelDiscoverySnapshot> {
  const exec = opts?.exec ?? defaultExecDiscover;
  const targets = opts?.channels?.length ? [...new Set(opts.channels)] : [...ALL_CHANNELS];

  const channels = await Promise.all(
    targets.map(async (channel) => {
      const spec = buildDiscoverCommand(channel);
      const res = await exec(spec);
      return parseChannelDiscovery(channel, res);
    }),
  );

  return {
    discoveredAt: opts?.now ?? Date.now(),
    channels,
    models: channels.flatMap((c) => c.models),
  };
}

export class HostModelDiscoveryCache {
  readonly #exec: DiscoverExecutor;
  readonly #ttlMs: number;
  readonly #cache = new Map<Channel, { result: ChannelDiscoveryResult; fetchedAt: number }>();
  readonly #inFlight = new Map<Channel, Promise<ChannelDiscoveryResult>>();

  constructor(opts?: { exec?: DiscoverExecutor; ttlMs?: number }) {
    this.#exec = opts?.exec ?? defaultExecDiscover;
    this.#ttlMs = opts?.ttlMs ?? DEFAULT_DISCOVERY_CACHE_TTL_MS;
  }

  invalidate(channel?: Channel): void {
    if (channel === undefined) {
      this.#cache.clear();
      return;
    }
    this.#cache.delete(channel);
  }

  async discover(opts?: {
    channels?: readonly Channel[];
    force?: boolean;
  }): Promise<ModelDiscoverySnapshot> {
    const targets = opts?.channels?.length ? [...new Set(opts.channels)] : [...ALL_CHANNELS];
    const force = Boolean(opts?.force);
    const now = Date.now();

    const channels = await Promise.all(
      targets.map(async (channel) => {
        if (!force && this.#ttlMs > 0) {
          const cached = this.#cache.get(channel);
          if (cached && now - cached.fetchedAt < this.#ttlMs) {
            return cached.result;
          }
        }
        let task = !force ? this.#inFlight.get(channel) : undefined;
        if (!task) {
          const spec = buildDiscoverCommand(channel);
          const launched = this.#exec(spec)
            .then((res) => {
              const result = parseChannelDiscovery(channel, res);
              if (this.#ttlMs > 0) {
                this.#cache.set(channel, { result, fetchedAt: Date.now() });
              }
              return result;
            })
            .finally(() => {
              if (this.#inFlight.get(channel) === launched) {
                this.#inFlight.delete(channel);
              }
            });
          this.#inFlight.set(channel, launched);
          task = launched;
        }
        return task;
      }),
    );

    return {
      discoveredAt: Date.now(),
      channels,
      models: channels.flatMap((c) => c.models),
    };
  }
}
