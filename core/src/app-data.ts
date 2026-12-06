import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { defaultDataDir as defaultDirectory, resolveDataDir as resolveDirectory } from '@ensem/shared/app-data';

function host() {
  return { platform: process.platform, home: homedir(), env: process.env, join, isAbsolute, resolve, exists: existsSync };
}

export function defaultDataDir(): string {
  return defaultDirectory(host());
}

export function resolveDataDir(override?: string): string {
  return resolveDirectory(host(), override);
}
