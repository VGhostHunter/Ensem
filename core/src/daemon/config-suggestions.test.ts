import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { suggestConfig } from './config-suggestions.ts';

it('uses offline lockfile templates and exposes only named package scripts with their source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ensem-config-suggestion-'));
  try {
    await writeFile(join(dir, 'pnpm-lock.yaml'), '');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo verify', deploy: 'echo deploy' } }));
    await writeFile(join(dir, 'conductor.json'), '{"setup":"danger"}');
    expect(await suggestConfig(dir)).toEqual({
      setupCommand: 'pnpm install --offline --frozen-lockfile',
      checkCommand: 'pnpm test',
      scripts: [{ name: 'test', command: 'echo verify', source: 'package.json' }],
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('ignores symlinked manifests and lockfiles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ensem-config-suggestion-'));
  try {
    await writeFile(join(dir, 'actual'), '{"scripts":{"test":"echo x"}}');
    await symlink(join(dir, 'actual'), join(dir, 'package.json'));
    await symlink(join(dir, 'actual'), join(dir, 'pnpm-lock.yaml'));
    expect(await suggestConfig(dir)).toEqual({ setupCommand: '', checkCommand: '', scripts: [] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('skips oversized manifests while preserving the offline lockfile suggestion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ensem-config-suggestion-'));
  try {
    await writeFile(join(dir, 'package-lock.json'), '');
    await writeFile(join(dir, 'package.json'), ' '.repeat(1024 * 1024 + 1));
    expect(await suggestConfig(dir)).toEqual({ setupCommand: 'npm ci --offline', checkCommand: '', scripts: [] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
