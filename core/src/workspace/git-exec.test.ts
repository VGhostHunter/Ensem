import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { execGit } from './git-exec.ts';

it('limits Git to its own environment and terminates an overdue or canceled child', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-git-child-'));
  vi.stubEnv('ENSEM_PRIVATE_MARKER', 'fixture');
  try {
    writeFileSync(join(dir, 'git'), '#!' + process.execPath + '\n' + [
      "if (process.argv[2] === 'env') console.log(process.env.ENSEM_PRIVATE_MARKER ?? 'filtered');",
      'else setInterval(() => {}, 100);',
    ].join('\n'), { mode: 0o700 });
    const env = { PATH: dir };
    await expect(execGit(dir, ['env'], env)).resolves.toMatchObject({ ok: true, stdout: 'filtered\n' });
    await expect(execGit(dir, ['wait'], env, { timeoutMs: 80 })).resolves.toMatchObject({ ok: false, failure: 'timeout' });
    const controller = new AbortController();
    const running = execGit(dir, ['wait'], env, { signal: controller.signal });
    controller.abort();
    await expect(running).resolves.toMatchObject({ ok: false, failure: 'aborted' });
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
