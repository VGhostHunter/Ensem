import { execFile, spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { killProcessTree } from '../agents/workspace-process.ts';
import { recordDaemonEvent } from './diagnostics.ts';

const exec = promisify(execFile);
const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';
const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const;
const loginKeys = ['PATH', ...proxyKeys, ...proxyKeys.map(key => key.toLowerCase())];
const marker = 'ENSEM_LOGIN_ENV';

async function loginEnvironment(home: string): Promise<Record<string, string>> {
  const user = userInfo().username;
  // Only a fixed printf runs in the login shell. NUL framing separates its output
  // from profile banners and preserves spaces in PATH and proxy values.
  const command = "printf '\\0" + marker + "\\0'; printf '%s\\0' " + loginKeys.map(key => '"$' + key + '"').join(' ');
  const stdout = await new Promise<string>((done, fail) => {
    const child = spawn('/bin/zsh', ['-lc', command], {
      cwd: home, env: { HOME: home, USER: user, LOGNAME: user, SHELL: '/bin/zsh', PATH: systemPath },
      detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    const terminate = () => {
      clearTimeout(timeout);
      killProcessTree(child.pid, 'SIGKILL');
      child.stdout.destroy();
      fail(new Error('Login environment did not complete'));
    };
    const timeout = setTimeout(terminate, 3000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 128 * 1024) terminate();
    });
    child.once('error', fail);
    child.once('close', code => {
      clearTimeout(timeout);
      if (code === 0) done(output);
      else fail(new Error('Login environment command failed'));
    });
  });
  const fields = stdout.split('\0');
  const start = fields.lastIndexOf(marker) + 1;
  if (!start || fields.length <= start + loginKeys.length) throw new Error('Incomplete login environment');
  return Object.fromEntries(loginKeys.map((key, i) => [key, fields[start + i]!]));
}

export function systemProxies(output: string): Record<string, string> {
  const settings = new Map<string, string>();
  for (const match of output.matchAll(/^\s*(\w+)\s*:\s*(.+)$/gm)) settings.set(match[1]!, match[2]!.trim());
  const proxies: Record<string, string> = {};
  for (const [protocol, key] of [['HTTP', 'HTTP_PROXY'], ['HTTPS', 'HTTPS_PROXY'], ['SOCKS', 'ALL_PROXY']] as const) {
    if (settings.get(protocol + 'Enable') !== '1') continue;
    const host = settings.get(protocol + 'Proxy')?.replace(/^\[|\]$/g, '');
    const port = Number(settings.get(protocol + 'Port'));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    const address = isIP(host) === 6 ? '[' + host + ']' : host;
    proxies[key] = (protocol === 'SOCKS' ? 'socks5://' : 'http://') + address + ':' + port;
  }
  const array = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/.exec(output)?.[1] ?? '';
  const exclusions = Array.from(array.matchAll(/^\s*\d+\s*:\s*(.+)$/gm), m => m[1]!.trim().replace(/^\*\./, '.'));
  if (exclusions.length) proxies.NO_PROXY = exclusions.join(',');
  return proxies;
}

function applyEnvironment(home: string, login: Record<string, string>, system: Record<string, string>) {
  const paths = [
    ...(login.PATH ?? '').split(':'), dirname(process.execPath), join(home, '.local/bin'), join(home, '.claude/local'),
    join(home, '.local/share/claude/versions'), join(home, 'Library/Application Support/Claude/claude-code'),
    join(home, '.antigravity/antigravity/bin'), '/Applications/Codex.app/Contents/Resources/codex-cli/bin',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin', '/Applications/Antigravity.app/Contents/Resources/app/bin',
    '/opt/homebrew/bin', '/usr/local/bin', ...systemPath.split(':'),
  ];
  process.env.PATH = [...new Set(paths.filter(isAbsolute))].join(':');
  for (const key of proxyKeys) {
    const lower = key.toLowerCase();
    let value = login[lower] || login[key] || system[key];
    if (key === 'NO_PROXY') {
      const entries = [login[lower], login[key], system[key], '127.0.0.1,localhost,::1'].join(',').split(',');
      value = [...new Set(entries.map(x => x.trim()).filter(Boolean))].join(',');
    }
    for (const spelling of [key, lower]) {
      if (value) process.env[spelling] = value;
      else delete process.env[spelling];
    }
  }
}

// Installed only in the dedicated macOS daemon. Channel subprocesses select
// their permitted environment from this snapshot at launch.
export function createEnvironmentRefresh(dir: string) {
  const home = homedir();
  let login: Record<string, string> = {};
  let system: Record<string, string> = {};
  let refreshedAt = 0;
  let pending: Promise<void> | undefined;
  async function load() {
    const [shell, proxy] = await Promise.allSettled([
      loginEnvironment(home),
      exec('/usr/sbin/scutil', ['--proxy'], { timeout: 2000, maxBuffer: 128 * 1024 }),
    ]);
    if (shell.status === 'fulfilled') login = shell.value;
    else recordDaemonEvent(dir, 'loginEnvironmentUnavailable');
    if (proxy.status === 'fulfilled') system = systemProxies(proxy.value.stdout);
    else recordDaemonEvent(dir, 'systemProxiesUnavailable');
    applyEnvironment(home, login, system);
    refreshedAt = Date.now();
  }
  return async (force = false) => {
    if (!pending && (force || Date.now() - refreshedAt >= 60_000)) {
      pending = load().finally(() => { pending = undefined; });
    }
    await pending;
  };
}
