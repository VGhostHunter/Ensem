import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { RpcResult } from '@ensem/shared';
import { EDITOR_CATALOG } from '../src/shell/desktop-api.ts';
import type {
  EditorAppId,
  InstalledEditor,
  OpenWorktreeOutcome,
} from '../src/shell/desktop-api.ts';

const execFileAsync = promisify(execFile);
const STRICT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EditorScanOptions {
  applicationDirs?: readonly string[];
  toolboxDirs?: readonly string[];
}

function defaultApplicationDirs(): string[] {
  return ['/System/Applications/Utilities', '/Applications', join(homedir(), 'Applications')];
}

function defaultToolboxDirs(): string[] {
  const home = homedir();
  return [
    join(home, 'Applications', 'JetBrains Toolbox'),
    join(home, 'Library', 'Application Support', 'JetBrains', 'Toolbox', 'apps'),
  ];
}

function findAppInToolbox(dir: string, appNames: readonly string[], maxDepth = 4): string | null {
  if (maxDepth < 0 || !existsSync(dir)) return null;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (appNames.includes(entry.name)) {
      try {
        const real = realpathSync(full);
        if (real.endsWith('.app') && statSync(real).isDirectory()) return real;
      } catch {
        continue;
      }
    }
    if (!entry.name.endsWith('.app')) {
      const nested = findAppInToolbox(full, appNames, maxDepth - 1);
      if (nested) return nested;
    }
  }
  return null;
}

interface ResolvedEditorTarget {
  id: EditorAppId;
  label: string;
  kind: 'editor' | 'terminal';
  launchMode: { type: 'bundle'; bundleId: string } | { type: 'app-path'; appPath: string };
}

function resolveEditorInstallation(
  entry: (typeof EDITOR_CATALOG)[number],
  opts?: EditorScanOptions,
): ResolvedEditorTarget | null {
  const appDirs = opts?.applicationDirs ?? defaultApplicationDirs();
  const sysPaths = 'systemPaths' in entry ? entry.systemPaths : undefined;
  if (opts?.applicationDirs === undefined && sysPaths) {
    for (const sysPath of sysPaths) {
      if (existsSync(sysPath)) {
        return {
          id: entry.id,
          label: entry.label,
          kind: entry.kind,
          launchMode: { type: 'bundle', bundleId: entry.bundleIds[0] },
        };
      }
    }
  }
  for (const dir of appDirs) {
    for (const appName of entry.appNames) {
      const candidate = join(dir, appName);
      if (existsSync(candidate)) {
        return {
          id: entry.id,
          label: entry.label,
          kind: entry.kind,
          launchMode: { type: 'bundle', bundleId: entry.bundleIds[0] },
        };
      }
    }
  }
  const toolboxDirs = opts?.toolboxDirs ?? defaultToolboxDirs();
  for (const tbRoot of toolboxDirs) {
    const resolvedRoot = existsSync(tbRoot) ? realpathSync(tbRoot) : resolve(tbRoot);
    const found = findAppInToolbox(tbRoot, entry.appNames);
    if (found && (found === resolvedRoot || found.startsWith(resolvedRoot + sep))) {
      return {
        id: entry.id,
        label: entry.label,
        kind: entry.kind,
        launchMode: { type: 'app-path', appPath: found },
      };
    }
  }
  return null;
}

export function listInstalledEditors(opts?: EditorScanOptions): InstalledEditor[] {
  const out: InstalledEditor[] = [];
  for (const entry of EDITOR_CATALOG) {
    const resolved = resolveEditorInstallation(entry, opts);
    if (resolved) {
      out.push({ id: resolved.id, label: resolved.label, kind: resolved.kind });
    }
  }
  return out;
}

export interface OpenVerifiedDirectoryOptions extends EditorScanOptions {
  appId: EditorAppId;
  projectId: string;
  requirementId?: string | undefined;
  resolveWorktree: (input: {
    projectId: string;
    requirementId: string;
  }) => Promise<RpcResult<'worktrees.resolve'>>;
  resolveProjectDir: (projectId: string) => Promise<string | null>;
  execOpen?: (bin: string, args: readonly string[]) => Promise<void>;
}

export async function openVerifiedDirectoryWithApp(
  opts: OpenVerifiedDirectoryOptions,
): Promise<OpenWorktreeOutcome> {
  const catalogEntry = EDITOR_CATALOG.find((e) => e.id === opts.appId);
  if (!catalogEntry) {
    return {
      ok: false,
      reason: 'disallowed_app',
      message: `Unsupported editor or terminal "${String(opts.appId)}".`,
    };
  }
  const installed = resolveEditorInstallation(catalogEntry, opts);
  if (!installed) {
    return {
      ok: false,
      reason: 'app_not_installed',
      message: `${catalogEntry.label} is not installed on this Mac.`,
    };
  }

  let verifiedPath: string;
  if (opts.requirementId !== undefined) {
    const res = await opts.resolveWorktree({
      projectId: opts.projectId,
      requirementId: opts.requirementId,
    });
    if (!res.ok) {
      return { ok: false, reason: res.reason, message: res.message };
    }
    if (!existsSync(res.path)) {
      return {
        ok: false,
        reason: 'worktree_missing',
        message: 'Worktree disappeared before launch.',
      };
    }
    const real = realpathSync(res.path);
    if (real !== res.path || !statSync(real).isDirectory()) {
      return {
        ok: false,
        reason: 'realpath_mismatch',
        message: 'Worktree realpath changed after daemon verification.',
      };
    }
    verifiedPath = real;
  } else {
    const dir = await opts.resolveProjectDir(opts.projectId);
    if (!dir || !existsSync(dir)) {
      return {
        ok: false,
        reason: 'project_not_found',
        message: 'Registered project directory is unavailable.',
      };
    }
    const real = realpathSync(dir);
    if (!statSync(real).isDirectory()) {
      return {
        ok: false,
        reason: 'realpath_mismatch',
        message: 'Registered project path is not a directory.',
      };
    }
    verifiedPath = real;
  }

  const runOpen =
    opts.execOpen ??
    (async (bin: string, args: readonly string[]) => {
      await execFileAsync(bin, [...args]);
    });

  const args =
    installed.launchMode.type === 'bundle'
      ? ['-b', installed.launchMode.bundleId, verifiedPath]
      : ['-a', installed.launchMode.appPath, verifiedPath];
  await runOpen('/usr/bin/open', args);
  return { ok: true, path: verifiedPath };
}

export function buildSessionDeepLink(
  channel: 'codex' | 'claude',
  sessionId: string,
): string {
  const trimmed = sessionId.trim();
  if (!STRICT_UUID_RE.test(trimmed)) {
    throw new Error('Expected a strict RFC UUID session identifier.');
  }
  return channel === 'codex'
    ? `codex://threads/${trimmed}`
    : `claude://resume?session=${trimmed}`;
}
