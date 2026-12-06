import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';

export async function suggestConfig(dir: string) {
  async function regularFile(name: string): Promise<boolean> {
    try { return (await lstat(join(dir, name))).isFile(); } catch { return false; }
  }
  const locks = await Promise.all(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'].map(regularFile));
  const manager = locks[0] ? 'pnpm' : locks[1] ? 'npm' : locks[2] ? 'yarn' : null;
  const scripts: { name: string; command: string; source: string }[] = [];
  if (await regularFile('package.json')) {
    try {
      const handle = await open(join(dir, 'package.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid package manifest');
        const buffer = Buffer.alloc(1024 * 1024 + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 1024 * 1024) throw new Error('Package manifest too large');
        const manifest: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
        if (manifest && typeof manifest === 'object' && 'scripts' in manifest) {
          const values = manifest.scripts;
          if (values && typeof values === 'object') {
            for (const name of ['test', 'typecheck', 'lint', 'check']) {
              const command = (values as Record<string, unknown>)[name];
              if (typeof command === 'string') scripts.push({ name, command, source: 'package.json' });
            }
          }
        }
      } finally { await handle.close(); }
    } catch {}
  }
  const check = scripts.find((script) => script.name === 'test');
  return {
    setupCommand: manager === 'pnpm' ? 'pnpm install --offline --frozen-lockfile' : manager === 'npm' ? 'npm ci --offline' : manager === 'yarn' ? 'yarn install --offline --frozen-lockfile' : '',
    checkCommand: check && manager ? `${manager} ${manager === 'npm' ? 'run ' : ''}test` : '',
    scripts,
  };
}
