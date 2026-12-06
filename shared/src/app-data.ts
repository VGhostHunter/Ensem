interface DataDirectoryHost {
  platform: string;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  join: (...parts: string[]) => string;
  isAbsolute: (path: string) => boolean;
  exists: (path: string) => boolean;
}

export function defaultDataDir({ platform, home, env, join, isAbsolute, exists }: DataDirectoryHost): string {
  const legacy = join(home, 'Library', 'Application Support', 'Ensem');
  if (platform === 'darwin') return legacy;

  const windows = platform === 'win32';
  const configuredBase = windows ? env.LOCALAPPDATA : env.XDG_DATA_HOME;
  const defaultBase = windows ? join(home, 'AppData', 'Local') : join(home, '.local', 'share');
  const base = configuredBase && isAbsolute(configuredBase) ? configuredBase : defaultBase;
  const native = join(base, 'Ensem');
  // Older installations used the macOS path on every platform. Keep using
  // their existing data until a native directory is present or explicitly set.
  if (!exists(native) && ['ensem.db', 'models.json', 'worktrees'].some(name => exists(join(legacy, name)))) {
    return legacy;
  }
  return native;
}

export function resolveDataDir(
  host: DataDirectoryHost & { resolve: (path: string) => string },
  override = host.env.ENSEM_DATA_DIR,
): string {
  const custom = override?.trim();
  return custom ? host.resolve(custom) : defaultDataDir(host);
}
