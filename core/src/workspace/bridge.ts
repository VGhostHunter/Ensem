import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, open, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { runGitRaw } from './git-exec.ts';
import type { GitExecOptions } from './git-exec.ts';

const DEFAULT_ENV_CANDIDATES = ['.env', '.env.local', '.env.development', '.env.test'];
const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist)$/i;

export function isLocalEnvFile(name: string): boolean {
  return (name === '.env' || name.startsWith('.env.')) && !SAFE_ENV_TEMPLATE_RE.test(name);
}

export function collectBridgeCandidates(projectDir: string): string[] {
  const candidates = new Set<string>(DEFAULT_ENV_CANDIDATES);

  // 动态扫描项目根目录下所有 .env 与 .env.* 本地配置文件（排除公开模板如 .env.example）。
  if (existsSync(projectDir)) {
    try {
      for (const name of readdirSync(projectDir)) {
        if (isLocalEnvFile(name)) {
          candidates.add(name);
        }
      }
    } catch {}
  }

  const includeFile = join(projectDir, '.worktreeinclude');
  if (existsSync(includeFile)) {
    const lines = readFileSync(includeFile, 'utf8').split('\n');
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const norm = normalize(trimmed).replace(/^(\.\/)+/, '');
      if (!norm || norm.startsWith('..') || isAbsolute(norm)) continue;
      candidates.add(norm);
    }
  }
  return [...candidates];
}

// Only copy local inputs into missing, ordinary paths inside the new checkout.
export async function bridgeMissingFiles(
  projectDir: string,
  wsPath: string,
  candidates: readonly string[],
  beforeCopy?: (relativePath: string, hash: string) => Promise<void>,
  gitOptions?: GitExecOptions,
): Promise<string[]> {
  const root = realpathSync(projectDir);
  const worktree = realpathSync(wsPath);
  const localFiles = candidates.filter(rel => !rel.split(sep).some(part => part.toLowerCase() === '.git') &&
    existsSync(join(root, rel)));
  if (!localFiles.length) return [];
  // A file tracked on either side belongs to that revision. In particular a
  // local bridge must not resurrect a file deliberately deleted by the candidate.
  const tracked = new Set<string>();
  for (let i = 0; i < localFiles.length; i += 32) {
    const args = ['ls-tree', '-z', '--name-only', 'HEAD', '--', ...localFiles.slice(i, i + 32)];
    const results = await Promise.all([root, worktree].map(dir => runGitRaw(dir, args, { GIT_LITERAL_PATHSPECS: '1' }, gitOptions)));
    for (const result of results) {
      if (!result.ok) throw new Error('Cannot determine tracked worktree inputs: ' + result.stderr.trim());
      for (const path of result.stdout.split('\0')) tracked.add(path);
    }
  }
  const bridged: string[] = [];
  for (const rel of localFiles) {
    gitOptions?.signal?.throwIfAborted();
    if (tracked.has(rel)) continue;
    const src = join(root, rel);
    const dest = join(worktree, rel);
    let bytes: Buffer;
    let mode: number;
    try {
      if (!realpathSync(src).startsWith(root + sep) || !(await stat(src)).isFile()) continue;
      // The candidate tree can contain symlinks, including dangling ones.
      let ancestor = dirname(dest);
      while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
      if (realpathSync(ancestor) !== ancestor) continue;
      const existing = lstatSync(dest, { throwIfNoEntry: false });
      if (existing) {
        if (existing.isFile()) bridged.push(rel);
        continue;
      }
      await mkdir(dirname(dest), { recursive: true });
      const handle = await open(src, 'r');
      try {
        const metadata = await handle.stat();
        if (!metadata.isFile()) continue;
        mode = metadata.mode & 0o777;
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch {
      // A missing or unreadable local input remains optional.
      continue;
    }
    if (beforeCopy) await beforeCopy(rel, createHash('sha256').update(bytes).digest('hex'));
    try {
      await writeFile(dest, bytes, { flag: 'wx', mode });
      bridged.push(rel);
    } catch (error) {
      if (beforeCopy && !(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
  return bridged;
}
