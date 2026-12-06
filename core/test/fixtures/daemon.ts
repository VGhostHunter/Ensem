import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeRunner } from '../../src/agents/fake.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { openStore } from '../../src/store/repos.ts';
import { GitWorkspaceManager } from '../../src/workspace/git.ts';

const [dataDir, crashAfter] = process.argv.slice(2);
if (!dataDir) throw new Error('Expected a fixture data directory');
const crashAfterPublish = crashAfter === 'withActiveClaim';
if (crashAfter) {
  const store = openStore(':memory:');
  const prototype = Object.getPrototypeOf(store);
  store.close();
  const original = prototype[crashAfter];
  // The transaction has returned before the caller receives the result or records completion.
  prototype[crashAfter] = function (...args: unknown[]) {
    const result = original.apply(this, args);
    if (crashAfterPublish ? result === true : result.ok) process.kill(process.pid, 'SIGKILL');
    return result;
  };
}
const runner = new FakeRunner(crashAfterPublish ? {
  'gpt-codex': [{
    onRun: req => writeFileSync(join(req.cwd, 'result.txt'), 'published'),
    json: { summary: 'Written', filesTouched: ['result.txt'], questionsForUser: [] },
  }],
  'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
} : {
  'gpt-codex': [{ json: { summary: 'Waiting', filesTouched: [], questionsForUser: ['Continue?'] } }],
});
const server = await startDaemon({ dataDir, port: 0, runner, probeChannels: false,
  workspace: new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'test-worktrees'), legacyWorktreesRoot: join(dataDir, 'worktrees') }) });
if (!server) throw new Error('Fixture data directory already has an owner');
process.send!('ready', () => process.disconnect?.());
