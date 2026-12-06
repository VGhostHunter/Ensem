import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { WorkspaceStateError, assertWorktreeIntegrity, runGitRaw } from './git-exec.ts';
import type { CandidateSnapshot, Workspace } from './git-exec.ts';

export interface Snapshot {
  status: string;
  tags: Map<string, string>;
  refs?: ReadonlyMap<string, string>;
  sharedFiles?: ReadonlyMap<string, string>;
  registeredBranches?: ReadonlySet<string>;
}

const MAX_SYMLINK_DEPTH = 40;

export async function captureSnapshot(projectDir: string): Promise<Snapshot> {
  const [status, refs, common] = await Promise.all([
    runGitRaw(projectDir, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
    runGitRaw(projectDir, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)']),
    runGitRaw(projectDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
  ]);
  for (const result of [status, refs, common]) {
    if (!result.ok) {
      throw new WorkspaceStateError(projectDir, 'Cannot inspect project Git state: ' + result.stderr.trim());
    }
  }

  const tags = new Map<string, string>();
  const sharedRefs = new Map<string, string>();
  for (const line of refs.stdout.trimEnd().split('\n')) {
    const [ref, sha, symbolic] = line.split('\0');
    if (!ref || !sha) continue;
    const identity = symbolic ? sha + ' ' + symbolic : sha;
    if (ref.startsWith('refs/tags/')) tags.set(ref.slice('refs/tags/'.length), identity);
    else sharedRefs.set(ref, identity);
  }
  try {
    const gitDir = common.stdout.replace(/\n$/, '');
    const [sharedFiles, registeredBranches] = await Promise.all([captureSharedGitFiles(gitDir), registeredWorkspaceBranches(gitDir)]);
    return { status: status.stdout, tags, refs: sharedRefs, sharedFiles, registeredBranches };
  } catch (error) {
    throw new WorkspaceStateError(projectDir, 'Cannot inspect shared Git config and hooks: ' + String(error));
  }
}

async function registeredWorkspaceBranches(common: string): Promise<Set<string>> {
  const root = join(common, 'worktrees');
  const branches = new Set<string>();
  const registrations = await readdir(root, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  for (const registration of registrations) {
    if (!registration.isDirectory()) continue;
    const admin = join(root, registration.name);
    try {
      const marker = JSON.parse(await readFile(join(admin, 'ensem-workspace.json'), 'utf8')) as { requirementId?: unknown } | null;
      if (typeof marker?.requirementId !== 'string') continue;
      const ref = 'refs/heads/ensem/' + marker.requirementId;
      if ((await readFile(join(admin, 'HEAD'), 'utf8')).trim() === 'ref: ' + ref) branches.add(ref);
    } catch {
      // A removed or unrecognized registration cannot explain a new ref.
    }
  }
  return branches;
}

async function captureSharedGitFiles(gitDir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  async function visit(relative: string): Promise<void> {
    const path = join(gitDir, relative);
    const entry = await lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (!entry) return;
    if (entry.isSymbolicLink()) {
      files.set(relative, 'link:' + await readlink(path));
    } else if (entry.isDirectory()) {
      files.set(relative, 'directory:' + entry.mode);
      for (const name of await readdir(path)) await visit(join(relative, name));
    } else if (entry.isFile()) {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
        files.set(relative, entry.mode + ':' + hash.digest('hex'));
      } finally { await file.close(); }
    } else {
      files.set(relative, 'special:' + entry.mode);
    }
  }
  await visit('config');
  await visit('hooks');
  return files;
}

export function changedTags(before: Snapshot, after: Snapshot): string[] {
  const names = new Set([...before.tags.keys(), ...after.tags.keys()]);
  return [...names]
    .filter((tag) => before.tags.get(tag) !== after.tags.get(tag))
    .map((tag) => 'git-tag:' + tag);
}

export function changedSharedGit(before: Snapshot, after: Snapshot, workspaceBranch: string): string[] {
  const changes = changedTags(before, after);
  if (before.refs && after.refs) {
    const ownRef = 'refs/heads/' + workspaceBranch;
    for (const ref of new Set([...before.refs.keys(), ...after.refs.keys()])) {
      const prior = before.refs.get(ref);
      const current = after.refs.get(ref);
      if (ref === ownRef || prior === current) continue;
      // Another invocation may reserve a fresh checkout at the unmodified
      // project base while this writer runs. Edits to an existing ref count.
      if (prior === undefined && current === after.refs.get('refs/heads/ensem/work') &&
          after.registeredBranches?.has(ref)) continue;
      changes.push('git-ref:' + ref);
    }
  }
  if (before.sharedFiles && after.sharedFiles) {
    for (const path of new Set([...before.sharedFiles.keys(), ...after.sharedFiles.keys()])) {
      if (before.sharedFiles.get(path) !== after.sharedFiles.get(path)) changes.push('git-file:' + path);
    }
  }
  return changes;
}

function isWithinRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + sep);
}

/**
 * POSIX-faithful component-by-component symlink resolution.
 * Never runs lexical path.resolve before expanding intermediate symlinks, preventing
 * chained dangling-symlink bypasses such as `a/b/c/up -> ../../..` + `pwn -> a/b/c/up/../nonexistent`.
 */
async function resolveSymlinkTarget(
  root: string,
  linkRelPath: string,
  rawTarget: string,
): Promise<{ escaped: boolean; target: string }> {
  const linkDir = dirname(join(root, linkRelPath));
  let current: string;
  if (isAbsolute(rawTarget)) {
    current = sep;
  } else {
    try {
      current = await realpath(linkDir);
    } catch {
      current = linkDir;
    }
  }

  const queue = rawTarget.split('/');
  let expansions = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      current = dirname(current);
      continue;
    }

    const next = join(current, seg);
    let stat;
    try {
      stat = await lstat(next);
    } catch {
      // Dangling tail segment: preserve literal path without backtracking through symlinks.
      current = next;
      continue;
    }

    if (stat.isSymbolicLink()) {
      expansions += 1;
      if (expansions > MAX_SYMLINK_DEPTH) {
        return { escaped: true, target: next };
      }
      const nested = await readlink(next);
      if (isAbsolute(nested)) {
        current = sep;
      }
      queue.unshift(...nested.split('/'));
    } else {
      current = next;
    }
  }

  return { escaped: !isWithinRoot(current, root), target: current };
}

async function collectCandidateDiffSymlinks(
  wsPath: string,
  candidate: Pick<CandidateSnapshot, 'baseSha' | 'headSha'>,
): Promise<Map<string, string>> {
  const symlinks = new Map<string, string>();
  // 不使用 --diff-filter=AMCR，避免漏检状态为 T（普通文件替换为软链）的类型变更。
  const diffRes = await runGitRaw(wsPath, [
    'diff-tree',
    '-r',
    '-z',
    candidate.baseSha,
    candidate.headSha,
  ]);
  if (!diffRes.ok) {
    throw new WorkspaceStateError(wsPath, 'Cannot inspect candidate diff symlinks: ' + diffRes.stderr.trim());
  }
  if (!diffRes.stdout) return symlinks;

  const tokens = diffRes.stdout.split('\0');
  for (let i = 0; i < tokens.length; ) {
    const meta = tokens[i++];
    if (!meta || !meta.startsWith(':')) break;
    const parts = meta.slice(1).split(' ');
    const dstMode = parts[1];
    const dstSha = parts[3];
    const status = parts[4] ?? '';
    let relPath: string | undefined;
    if (status.startsWith('R') || status.startsWith('C')) {
      i += 1; // skip src path
      relPath = tokens[i++];
    } else {
      relPath = tokens[i++];
    }
    if (status !== 'D' && dstMode === '120000' && dstSha && relPath) {
      const blob = await runGitRaw(wsPath, ['cat-file', 'blob', dstSha]);
      if (!blob.ok) {
        throw new WorkspaceStateError(wsPath, `Cannot read symlink blob ${dstSha} for ${relPath}: ${blob.stderr.trim()}`);
      }
      symlinks.set(relPath, blob.stdout);
    }
  }
  return symlinks;
}

async function collectUncommittedSymlinks(
  wsPath: string,
  root: string,
): Promise<Map<string, string>> {
  const symlinks = new Map<string, string>();
  const statusRes = await runGitRaw(wsPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!statusRes.ok) {
    throw new WorkspaceStateError(wsPath, 'Cannot inspect uncommitted symlinks: ' + statusRes.stderr.trim());
  }
  if (!statusRes.stdout) return symlinks;

  const tokens = statusRes.stdout.split('\0');
  for (let i = 0; i < tokens.length; ) {
    const entry = tokens[i++];
    if (!entry || entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const relPath = entry.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1; // skip original path
    }
    if (!relPath || relPath === '.git' || x === 'D' || y === 'D') continue;
    try {
      const full = join(root, relPath);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        symlinks.set(relPath, await readlink(full));
      }
    } catch {}
  }
  return symlinks;
}

export async function findEscapes(
  ws: Workspace,
  before?: Snapshot,
  candidate?: Pick<CandidateSnapshot, 'baseSha' | 'headSha'>,
): Promise<string[]> {
  assertWorktreeIntegrity(ws);
  const escapes = before ? changedSharedGit(before, await captureSnapshot(ws.projectDir), ws.branch) : [];
  const root = await realpath(ws.path);

  const symlinks = candidate
    ? await collectCandidateDiffSymlinks(ws.path, candidate)
    : new Map<string, string>();

  const uncommitted = await collectUncommittedSymlinks(ws.path, root);
  for (const [relPath, rawTarget] of uncommitted) {
    symlinks.set(relPath, rawTarget);
  }

  for (const [relPath, rawTarget] of symlinks) {
    const resolved = await resolveSymlinkTarget(root, relPath, rawTarget);
    if (resolved.escaped) {
      escapes.push(`symlink:${relPath} -> ${resolved.target}`);
    }
  }

  return escapes;
}
