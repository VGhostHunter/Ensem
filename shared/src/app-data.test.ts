import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { expect, it } from 'vitest';
import { defaultDataDir, resolveDataDir } from './app-data.ts';

function host(platform: string, home: string, env: Record<string, string> = {}, exists: (path: string) => boolean = () => false) {
  const { join, isAbsolute, resolve } = platform === 'win32' ? win32 : posix;
  return { platform, home, env, join, isAbsolute, resolve, exists };
}

it('resolves native application data paths and rejects a relative XDG base', () => {
  const home = '/fixture/ensem-user';
  expect(defaultDataDir(host('darwin', home)))
    .toBe('/fixture/ensem-user/Library/Application Support/Ensem');
  expect(defaultDataDir(host('linux', home, { XDG_DATA_HOME: '/custom/data' })))
    .toBe('/custom/data/Ensem');
  expect(defaultDataDir(host('linux', home, { XDG_DATA_HOME: 'relative/data' })))
    .toBe('/fixture/ensem-user/.local/share/Ensem');
  expect(defaultDataDir(host('win32', 'C:\\Users\\Fixture', { LOCALAPPDATA: 'D:\\Local' })))
    .toBe('D:\\Local\\Ensem');
  expect(defaultDataDir(host('win32', 'C:\\Users\\Fixture')))
    .toBe('C:\\Users\\Fixture\\AppData\\Local\\Ensem');
  expect(resolveDataDir(host('linux', home, { ENSEM_DATA_DIR: '/override' }))).toBe('/override');
  expect(resolveDataDir(host('linux', home, { ENSEM_DATA_DIR: '/override' }), ' ./my-data ')).toBe(resolve('my-data'));
});

it('continues using an existing legacy non-macOS data directory until the native location exists', () => {
  const home = mkdtempSync(join(tmpdir(), 'ensem-platform-data-'));
  try {
    const legacy = join(home, 'Library', 'Application Support', 'Ensem');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'models.json'), '[]');
    expect(defaultDataDir(host('linux', home, {}, existsSync))).toBe(legacy);
    const native = join(home, '.local', 'share', 'Ensem');
    mkdirSync(native, { recursive: true });
    expect(defaultDataDir(host('linux', home, {}, existsSync))).toBe(native);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
