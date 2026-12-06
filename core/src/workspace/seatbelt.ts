import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
type Availability = { ok: true } | { ok: false; reason: string };
let verifiedSeatbelt = false;

export function resetSeatbeltProbeForTest(): void {
  verifiedSeatbelt = false;
}

export function probeSeatbelt(customProbeForTest?: () => void): Availability {
  if (verifiedSeatbelt) {
    return { ok: true };
  }
  if (!customProbeForTest && (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC))) {
    return { ok: false, reason: 'macOS sandbox-exec is unavailable' };
  }
  try {
    if (customProbeForTest) {
      customProbeForTest();
    } else {
      execFileSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
        stdio: 'pipe',
        timeout: 3_000,
      });
    }
    verifiedSeatbelt = true;
    return { ok: true };
  } catch (err) {
    // Do NOT cache transient probe failures (e.g. momentary 3s timeout under heavy load).
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

function addPathVariants(set: Set<string>, target: string | undefined): void {
  if (!target) return;
  const normalized = resolve(target);
  set.add(normalized);
  set.add(safeRealpath(normalized));
}

function deriveGitDir(wsPath: string): string | undefined {
  const dotGit = join(wsPath, '.git');
  try {
    const st = lstatSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (!st.isFile()) return undefined;
    const content = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
    if (!match?.[1]) return undefined;
    return safeRealpath(isAbsolute(match[1]) ? match[1] : resolve(wsPath, match[1]));
  } catch {
    return undefined;
  }
}

function deriveGitCommonDir(gitDir: string | undefined): string | undefined {
  if (!gitDir) return;
  try {
    const pointer = join(gitDir, 'commondir');
    if (lstatSync(pointer).isFile()) {
      const raw = readFileSync(pointer, 'utf8').trim();
      if (raw) return safeRealpath(isAbsolute(raw) ? raw : resolve(gitDir, raw));
    }
  } catch {}
  return gitDir;
}

export interface GateSeatbeltOptions {
  allowNetwork?: boolean;
  projectDir?: string;
  gitDir?: string;
  gitCommonDir?: string;
  dataDir?: string;
  privateInputs?: readonly string[];
}

const SENSITIVE_CREDENTIAL_REL_PATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.claude',
  '.codex',
  '.gemini',
  '.dsh',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.docker',
  '.kube',
  '.git-credentials',
  '.gitconfig',
  '.config/git',
  '.zsh_history',
  '.bash_history',
  '.azure',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.yarnrc',
  '.yarnrc.yml',
  '.config/gh',
  '.config/gcloud',
  '.config/op',
  '.config/hub',
  '.config/helm',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Mail',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
];

const DEFAULT_APP_DATA_REL_PATH = 'Library/Application Support/Ensem';

const DAEMON_STATE_FILES: readonly string[] = [
  'token',
  'daemon.json',
  'daemon.lock',
  'ensem.db',
  'ensem.db-wal',
  'ensem.db-shm',
];

const SYSTEM_READ_DIRS = [
  '/System/Library', '/usr/bin', '/usr/lib', '/usr/libexec', '/usr/share', '/usr/include',
  '/bin', '/sbin', '/Library/Developer', '/Applications/Xcode.app/Contents',
  '/Library/Apple/System/Library/Frameworks', '/Library/Apple/System/Library/PrivateFrameworks',
  '/private/var/db/dyld', '/private/var/db/timezone', '/private/etc/ssl', '/dev/fd',
  '/System/Cryptexes/OS', '/System/Volumes/Preboot/Cryptexes/OS',
  ...['/opt/homebrew', '/usr/local'].flatMap(root =>
    ['bin', 'sbin', 'Cellar', 'opt', 'lib', 'share', 'include', 'Frameworks'].map(path => join(root, path))),
];

const DEVICES = [
  '/dev/null', '/dev/zero', '/dev/tty', '/dev/random', '/dev/urandom',
];
const SYSTEM_READ_FILES = [
  // Recent macOS releases open the root directory during dyld startup.
  '/', '/private/var/select/sh', '/private/var/db/xcode_select_link', '/private/etc/hosts', '/private/etc/resolv.conf',
  '/private/etc/services', '/private/etc/localtime', '/Library/Preferences/com.apple.dt.Xcode.plist', ...DEVICES,
];

const USER_TOOLCHAINS = [
  '.nvm/versions/node', '.volta/bin', '.volta/tools/image', '.local/share/fnm/node-versions',
  'Library/Application Support/fnm/node-versions', '.local/share/mise/installs', '.local/share/mise/shims',
  '.asdf/installs', '.asdf/shims', '.pyenv/versions', '.pyenv/shims',
  '.rustup/toolchains', '.cargo/bin', '.bun/bin', 'Library/pnpm', '.local/share/pnpm',
];

function isWithin(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(parent === '/' ? '/' : parent + '/');
}

function rules(filter: 'subpath' | 'literal', paths: Iterable<string>): string[] {
  return [...paths].map(path => '  (' + filter + ' ' + JSON.stringify(path) + ')');
}

export function renderGateSeatbeltProfile(
  wsPath: string,
  extraWritableDirs: readonly string[] = [],
  opts?: GateSeatbeltOptions,
): string {
  const workspace = new Set<string>();
  addPathVariants(workspace, wsPath);
  const gitDir = opts?.gitDir ?? deriveGitDir(safeRealpath(resolve(wsPath)));
  const commonDir = opts?.gitCommonDir ?? deriveGitCommonDir(gitDir);
  const home = homedir();
  const dataDirs = new Set<string>();
  addPathVariants(dataDirs, join(home, DEFAULT_APP_DATA_REL_PATH));
  addPathVariants(dataDirs, opts?.dataDir);

  const broadRoots = new Set<string>([
    '/', '/Users', '/private', '/var', '/private/var', '/Volumes', '/tmp', '/private/tmp', '/private/var/tmp',
    '/usr', '/usr/local', '/opt', '/opt/homebrew', '/System', '/System/Volumes', '/System/Volumes/Data', '/Library',
  ]);
  for (const path of [home, join(home, 'Library'), join(home, 'Library', 'Application Support'), tmpdir()]) {
    addPathVariants(broadRoots, path);
  }
  const credentials = new Set<string>();
  for (const rel of SENSITIVE_CREDENTIAL_REL_PATHS) addPathVariants(credentials, join(home, rel));

  const writable = new Set(workspace);
  for (const dir of extraWritableDirs) {
    const real = safeRealpath(resolve(dir));
    if (broadRoots.has(real) || [...credentials].some(path => isWithin(real, path)) ||
        [...dataDirs].some(data => isWithin(real, data) || isWithin(data, real)) ||
        (opts?.projectDir && isWithin(safeRealpath(resolve(opts.projectDir)), real))) continue;
    addPathVariants(writable, dir);
  }

  const readDirs = new Set(writable);
  const readFiles = new Set<string>();
  for (const path of SYSTEM_READ_DIRS) addPathVariants(readDirs, path);
  for (const path of SYSTEM_READ_FILES) addPathVariants(readFiles, path);
  for (const rel of USER_TOOLCHAINS) addPathVariants(readDirs, join(home, rel));
  addPathVariants(readFiles, join(home, '.rustup', 'settings.toml'));
  const executable = safeRealpath(process.execPath);
  const executableDir = dirname(executable);
  const appBundle = /^(.+\.app\/Contents)\//.exec(executable)?.[1];
  if (appBundle) addPathVariants(readDirs, appBundle);
  else if (basename(executableDir) === 'bin' && dirname(executableDir) !== home &&
      !broadRoots.has(dirname(executableDir))) addPathVariants(readDirs, dirname(executableDir));
  else addPathVariants(readFiles, executable);

  const protectedGit = new Set<string>();
  for (const path of workspace) addPathVariants(protectedGit, join(path, '.git'));
  addPathVariants(protectedGit, commonDir);
  if (commonDir) {
    // Git plumbing can inspect the candidate history and linked checkout metadata.
    // The source checkout and Git hooks are outside the readable directories.
    for (const dir of ['objects', 'refs', 'reftable']) addPathVariants(readDirs, join(commonDir, dir));
    for (const file of ['HEAD', 'commondir', 'config', 'config.worktree', 'index', 'packed-refs', 'shallow']) {
      addPathVariants(readFiles, join(commonDir, file));
    }
  }
  if (gitDir && commonDir && gitDir !== commonDir && isWithin(gitDir, commonDir)) addPathVariants(readDirs, gitDir);

  const privateInputs = new Set<string>();
  for (const rel of opts?.privateInputs ?? []) {
    if (isAbsolute(rel)) continue;
    for (const directory of workspace) {
      const path = resolve(directory, rel);
      if (path !== directory && isWithin(path, directory)) addPathVariants(privateInputs, path);
    }
  }

  // Seatbelt evaluates the last matching rule. Grant workspace and git inputs
  // explicitly, then protect credentials and the daemon state from broad mounts.
  const allowedReadDirs = [...readDirs].filter(path => !broadRoots.has(safeRealpath(path)) &&
    (![...dataDirs].some(data => !broadRoots.has(data) && isWithin(path, data)) ||
    [...workspace].some(wt => path === wt) || (commonDir && isWithin(path, commonDir))));
  const deniedState = new Set<string>();
  for (const dir of dataDirs) {
    for (const file of DAEMON_STATE_FILES) addPathVariants(deniedState, join(dir, file));
  }
  const protectedWriteDirs = new Set([...protectedGit, ...credentials, ...privateInputs]);
  addPathVariants(protectedWriteDirs, opts?.projectDir);

  const ancestors = new Set<string>();
  for (const path of [...allowedReadDirs, ...readFiles]) {
    let parent = dirname(path);
    while (!ancestors.has(parent)) {
      ancestors.add(parent);
      if (parent === '/') break;
      parent = dirname(parent);
    }
  }
  return [
    '(version 1)',
    '(allow default)',
    '(deny mach-lookup)',
    '(deny mach-register)',
    ...(opts?.allowNetwork
      ? ['(allow mach-lookup (global-name "com.apple.mDNSResponder"))']
      : ['(deny network-outbound)', '(deny network-inbound)']),
    '(deny file-read*)',
    '(allow file-read*', ...rules('subpath', allowedReadDirs), ...rules('literal', readFiles), ')',
    '(allow file-read-metadata', ...rules('literal', ancestors), ')',
    '(deny file-read*', ...rules('subpath', credentials), ...rules('subpath', privateInputs), ...rules('literal', deniedState), ')',
    '(deny file-write*)',
    '(allow file-write*', ...rules('subpath', writable), ...rules('literal', DEVICES), ')',
    '(deny file-write*', ...rules('subpath', protectedWriteDirs), ...rules('literal', deniedState), ')',
  ].join('\n');
}
