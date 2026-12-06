import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { TestDaemonProcesses } from '../../test/fixtures/daemon-processes.ts';
import { readEndpoint } from './lock.ts';
import { systemProxies } from './environment.ts';

it('reads enabled system proxy protocols and exceptions, including IPv6 addresses', () => {
  expect(systemProxies(`<dictionary> {
    HTTPEnable : 0
    HTTPProxy : old.test
    HTTPPort : 80
    HTTPSEnable : 1
    HTTPSProxy : ::1
    HTTPSPort : 8888
    SOCKSEnable : 1
    SOCKSProxy : socks.test
    SOCKSPort : 1080
    ExceptionsList : <array> {
      0 : *.local
      1 : 127.0.0.0/8
    }
  }`)).toEqual({ HTTPS_PROXY: 'http://[::1]:8888', ALL_PROXY: 'socks5://socks.test:1080', NO_PROXY: '.local,127.0.0.0/8' });
  expect(systemProxies('<dictionary> {}')).toEqual({});
});

it.skipIf(process.platform !== 'darwin')('uses login PATH and proxy across clients and refreshes them without restarting', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ensem-login-'));
  const processes = new TestDaemonProcesses();
  onTestFinished(async () => {
    await processes.close();
    rmSync(home, { recursive: true, force: true });
  });
  const dataDir = join(home, 'data');
  const log = join(home, 'probe-samples');
  const profiles = ['terminal-a', 'terminal-b', 'login-before', 'login-after'];
  for (const profile of profiles) {
    const bin = join(home, profile);
    mkdirSync(bin);
    for (const cmd of ['codex', 'claude', 'dsh', 'agy']) {
      const script = `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' '${cmd}' '${profile}' "$HTTP_PROXY" "$NO_PROXY" >> "$HOME/probe-samples"\n`;
      writeFileSync(join(bin, cmd), script, { mode: 0o700 });
    }
  }
  const login = (profile: string) => writeFileSync(join(home, '.zprofile'),
    `export PATH="$HOME/${profile}:/usr/bin:/bin"\nexport HTTP_PROXY="http://${profile}:8080"\nexport NO_PROXY="example.test"\n`);
  const cli = (terminal: string, ...args: string[]) => processes.cli(dataDir, {
    env: { ...process.env, HOME: home, PATH: join(home, terminal), HTTP_PROXY: 'http://' + terminal },
    timeout: 15_000,
  })(...args);
  login('login-before');
  await cli('terminal-a', 'project', 'list');
  const original = readEndpoint(dataDir);
  for (const profile of ['login-before', 'login-after']) {
    login(profile);
    writeFileSync(log, '');
    await cli('terminal-b', 'models');
    const samples = readFileSync(log, 'utf8').trim().split('\n');
    expect(samples).toHaveLength(4);
    for (const sample of samples) {
      const [channel, bin, proxy, exclusions] = sample.split('|');
      expect(bin).toBe(profile);
      expect(proxy).toBe(channel === 'dsh' ? '' : 'http://' + profile + ':8080');
      expect(exclusions?.split(',')).toEqual(expect.arrayContaining(['example.test', 'localhost', '127.0.0.1', '::1']));
    }
    expect(readEndpoint(dataDir)).toEqual(original);
  }
}, 25_000);
