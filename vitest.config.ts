import { spawnSync } from 'node:child_process';
import { defineConfig } from 'vitest/config';

const hostSeatbelt =
  process.platform === 'darwin' &&
  spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    timeout: 3000,
  }).status === 0;

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'shared', root: './shared', include: ['src/**/*.test.ts'] } },
      {
        test: {
          name: 'core',
          root: './core',
          include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
          setupFiles: ['./test/setup-vitest.ts'],
          env: { ENSEM_TEST_HOST_SEATBELT: hostSeatbelt ? '1' : '0' },
        },
      },
      {
        test: {
          name: 'app',
          root: './app',
          environment: 'jsdom',
          include: ['src/**/*.test.{ts,tsx}', 'electron/**/*.test.ts'],
          setupFiles: ['./src/test-setup.ts'],
        },
      },
    ],
  },
});
