import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { expectGitExit, GitCommandError, hasInProgressGitOperation, internalGitArgs, runGit, runGitRaw } from './git-exec.ts';
import type { GitExecOptions, GitExecResult, WorkspaceDeliverResult } from './git-exec.ts';
import { gitEnvironment, startGit } from './git-process.ts';

const WORK_REF = 'refs/heads/ensem/work';
const CONFLICT: WorkspaceDeliverResult = { merged: false, conflict: true };
const DELIVERED: WorkspaceDeliverResult = { merged: true, conflict: false };
const ABORTED: WorkspaceDeliverResult = { merged: false, conflict: false, aborted: true };
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const lockedGitTimeout = 20_000;
type Checkout = { targetRef: string; targetSha: string; candidateSha: string };

function checkedGit(repo: string, args: string[], opts?: GitExecOptions, ...allowedCodes: number[]) {
  return runGitRaw(repo, args, undefined, opts).then(result => expectGitExit(args, result, ...allowedCodes));
}

// read-tree can overwrite ignored files. Inspect incoming paths with Git's untracked
// file rules, including ignored files and file/directory replacements.
async function wouldOverwriteLocalFile(repo: string, before: string, after: string, opts: GitExecOptions): Promise<boolean> {
  const added = await checkedGit(repo, [
    'diff-tree', '-r', '-z', '--no-renames', '--diff-filter=AT', '--name-only', before, after,
  ], opts);
  const paths = new Set<string>();
  for (const name of added.stdout.split('\0').filter(Boolean)) {
    let prefix = '';
    for (const component of name.split('/')) {
      prefix = prefix ? prefix + '/' + component : component;
      const entry = lstatSync(join(repo, prefix), { throwIfNoEntry: false });
      if (!entry) break;
      if (prefix === name || !entry.isDirectory()) {
        paths.add(prefix);
        break;
      }
    }
  }
  const existing = [...paths];
  for (let i = 0; i < existing.length; i += 32) {
    const local = await checkedGit(repo, [
      '--literal-pathspecs', 'ls-files', '--others', '--directory', '--no-empty-directory',
      '-z', '--', ...existing.slice(i, i + 32),
    ], opts);
    if (local.stdout) return true;
  }
  return false;
}

async function withRefTransaction<T>(
  repo: string,
  commands: readonly string[],
  signal: AbortSignal | undefined,
  prepared: (lockSignal: AbortSignal) => Promise<{ value: T; commit: boolean }>,
): Promise<{ result?: T; exit: GitExecResult; prepared: boolean }> {
  const opts = { ...(signal ? { signal } : {}), timeoutMs: lockedGitTimeout };
  const args = await internalGitArgs(repo, ['update-ref', '--stdin'], undefined, opts);
  signal?.throwIfAborted();
  const { child, closed, stop } = startGit(repo, args, gitEnvironment(undefined, true), { timeoutMs: lockedGitTimeout });
  const lock = new AbortController();
  const completion = closed.then(exit => {
    if (!lock.signal.aborted) lock.abort(new Error(exit.message ?? 'Git reference transaction exited'));
    return exit;
  });
  const abort = () => stop('aborted');
  signal?.addEventListener('abort', abort, { once: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  const replies = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let outcome: { value: T; commit: boolean } | undefined;
  let locked = false;
  let exit: GitExecResult;
  try {
    child.stdin.write(['start', ...commands, 'prepare', ''].join('\n'));
    for await (const reply of replies) {
      if (reply !== 'prepare: ok') continue;
      locked = true;
      // Read-only preflight commands still receive the caller's signal. Once
      // checkout starts, finish or compensate before allowing cancellation.
      signal?.removeEventListener('abort', abort);
      outcome = await prepared(lock.signal);
      break;
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    child.stdin.end(outcome?.commit ? 'commit\n' : 'abort\n');
    replies.close();
    const stopped = await completion;
    exit = {
      ok: stopped.code === 0 && !stopped.failure, code: stopped.code, stdout: '',
      stderr: [stopped.message, stderr].filter(Boolean).join('\n'),
      ...(stopped.failure ? { failure: stopped.failure } : {}),
    };
  }
  return { ...(outcome ? { result: outcome.value } : {}), exit, prepared: locked };
}

function journalPath(dataDir: string, repo: string): string {
  const key = createHash('sha256').update(repo).digest('hex');
  return join(dataDir, 'delivery-publications', key + '.json');
}

async function writeCheckoutJournal(path: string, checkout: Checkout): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staging = path + '.' + randomUUID();
  try {
    await writeFile(staging, JSON.stringify(checkout), { flag: 'wx', mode: 0o600, flush: true });
    // A pending checkout must be inspected before another attempt can replace it.
    await link(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}

async function checkoutMatches(repo: string, revision: string, opts: GitExecOptions): Promise<boolean> {
  const index = await checkedGit(repo, ['diff-index', '--cached', '--quiet', revision, '--'], opts, 1);
  if (!index.ok) return false;
  // Status can verify restored bytes without updating the cached stat data.
  const status = await checkedGit(repo, [
    'status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=none',
  ], opts);
  if (status.stdout.split('\0').some(entry => entry && entry[1] !== ' ')) return false;
  // read-tree checks the index's stat cache before replacing entries.
  // Refresh metadata without staging a content change.
  return (await checkedGit(repo, ['update-index', '--refresh'], opts, 1)).ok;
}

async function reconcileCheckout(repo: string, checkout: Checkout): Promise<boolean> {
  const { targetRef, targetSha, candidateSha } = checkout;
  const opts = { timeoutMs: lockedGitTimeout };
  await checkedGit(repo, ['check-ref-format', targetRef], opts);
  const liveTarget = await runGit(repo, ['rev-parse', '--verify', targetRef], undefined, opts);
  const published = await checkedGit(repo, ['merge-base', '--is-ancestor', candidateSha, liveTarget], opts, 1);
  if (published.ok) return true;
  const manual = 'Delivery checkout recovery requires inspection of the target ref, index and worktree at ' + repo;
  if (liveTarget !== targetSha) throw new Error(manual);

  const transaction = await withRefTransaction(repo, ['verify HEAD ' + targetSha], undefined, async lockSignal => {
    const lockedOpts = { ...opts, signal: lockSignal };
    const head = await checkedGit(repo, ['symbolic-ref', '--quiet', 'HEAD'], lockedOpts, 1);
    if (!head.ok || head.stdout.trim() !== targetRef || await hasInProgressGitOperation(repo, lockedOpts)) throw new Error(manual);
    if (await checkoutMatches(repo, targetSha, lockedOpts)) return { value: false, commit: false };
    if (!(await checkoutMatches(repo, candidateSha, lockedOpts)) ||
        await wouldOverwriteLocalFile(repo, candidateSha, targetSha, lockedOpts)) throw new Error(manual);
    lockSignal.throwIfAborted();
    await runGit(repo, ['read-tree', '-u', '-m', candidateSha, targetSha], undefined, opts);
    return { value: false, commit: false };
  });
  if (!transaction.prepared || !transaction.exit.ok) throw new Error(manual + ': ' + transaction.exit.stderr.trim());
  return false;
}

export async function recoverDeliveryCheckout(projectDir: string, dataDir: string): Promise<void> {
  const repo = realpathSync(projectDir);
  const path = journalPath(dataDir, repo);
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const checkout = JSON.parse(text) as Partial<Checkout> | null;
  if (!checkout || typeof checkout.targetRef !== 'string' || !checkout.targetRef.startsWith('refs/heads/') ||
      typeof checkout.targetSha !== 'string' || !shaPattern.test(checkout.targetSha) ||
      typeof checkout.candidateSha !== 'string' || !shaPattern.test(checkout.candidateSha)) {
    throw new Error('Invalid delivery publication record for ' + repo);
  }
  await reconcileCheckout(repo, { targetRef: checkout.targetRef, targetSha: checkout.targetSha, candidateSha: checkout.candidateSha });
  await rm(path, { force: true });
}

export async function publishDeliveryCandidate(
  projectDir: string,
  targetBranch: string,
  targetSha: string,
  workSha: string,
  candidateSha: string,
  signal?: AbortSignal,
  dataDir?: string,
): Promise<WorkspaceDeliverResult> {
  if (signal?.aborted) return ABORTED;
  const repo = realpathSync(projectDir);
  const targetRef = 'refs/heads/' + targetBranch;
  const opts = signal ? { signal } : {};
  if (!(await checkedGit(repo, ['check-ref-format', targetRef], opts, 1)).ok ||
      ![targetSha, workSha, candidateSha].every(sha => shaPattern.test(sha))) return CONFLICT;
  if (candidateSha === targetSha) {
    if (!(await checkedGit(repo, ['merge-base', '--is-ancestor', workSha, targetSha], opts, 1)).ok) return CONFLICT;
  } else {
    const parents = await runGit(repo, ['rev-list', '--parents', '-1', candidateSha], undefined, opts);
    if (parents !== [candidateSha, targetSha, workSha].join(' ')) return CONFLICT;
  }
  if (dataDir) await recoverDeliveryCheckout(repo, dataDir);

  const headArgs = ['symbolic-ref', '--quiet', 'HEAD'];
  const head = await checkedGit(repo, headArgs, opts, 1);
  const headRef = head.ok ? head.stdout.trim() : undefined;
  const commands: string[] = [];
  if (headRef !== targetRef && headRef !== WORK_REF) {
    commands.push('option no-deref', headRef
      ? 'symref-verify HEAD ' + headRef
      : 'verify HEAD ' + await runGit(repo, ['rev-parse', '--verify', 'HEAD'], undefined, opts));
  }
  const target = headRef === targetRef ? 'HEAD' : targetRef;
  const work = headRef === WORK_REF ? 'HEAD' : WORK_REF;
  if (targetRef !== WORK_REF) commands.push('verify ' + work + ' ' + workSha);
  else if (workSha !== targetSha) return CONFLICT;
  commands.push(candidateSha === targetSha
    ? 'verify ' + target + ' ' + targetSha
    : 'update ' + target + ' ' + candidateSha + ' ' + targetSha);

  const checkout = { targetRef, targetSha, candidateSha };
  const journal = dataDir ? journalPath(dataDir, repo) : undefined;
  let attemptedCheckout = false;
  let journalCreated = false;
  try {
    const transaction = await withRefTransaction(repo, commands, signal, async lockSignal => {
      const preflightSignal = signal ? AbortSignal.any([signal, lockSignal]) : lockSignal;
      const lockedOpts = { signal: preflightSignal, timeoutMs: lockedGitTimeout };
      const conflict = { value: CONFLICT, commit: false };
      const lockedHead = await checkedGit(repo, headArgs, lockedOpts, 1);
      if (lockedHead.code !== head.code || lockedHead.stdout !== head.stdout ||
          await hasInProgressGitOperation(repo, lockedOpts)) return conflict;
      const symbolic = await checkedGit(repo, ['symbolic-ref', '--quiet', targetRef], lockedOpts, 1);
      if (symbolic.ok) return conflict;
      const listing = await runGit(repo, ['worktree', 'list', '--porcelain', '-z'], undefined, lockedOpts);
      let current = false;
      for (const record of listing.split('\0\0')) {
        const fields = record.split('\0');
        if (!fields.includes('branch ' + targetRef)) continue;
        const path = fields[0]!.slice('worktree '.length);
        if (path !== repo) return { value: { ...CONFLICT, checkedOutAt: path }, commit: false };
        current = true;
      }
      if (current && candidateSha !== targetSha) {
        if (!(await checkoutMatches(repo, targetSha, lockedOpts)) ||
            await wouldOverwriteLocalFile(repo, targetSha, candidateSha, lockedOpts)) return conflict;
        preflightSignal.throwIfAborted();
        if (journal) {
          await writeCheckoutJournal(journal, checkout);
          journalCreated = true;
        }
        preflightSignal.throwIfAborted();
        attemptedCheckout = true;
        await runGit(repo, ['read-tree', '-u', '-m', targetSha, candidateSha], undefined, { timeoutMs: lockedGitTimeout });
      } else {
        preflightSignal.throwIfAborted();
      }
      return { value: DELIVERED, commit: true };
    });
    if (!transaction.exit.ok) {
      if (!transaction.prepared && !transaction.exit.failure) {
        const [fresh, source, target] = await Promise.all([
          checkedGit(repo, headArgs, opts, 1),
          checkedGit(repo, ['rev-parse', '--quiet', '--verify', WORK_REF], opts, 1),
          checkedGit(repo, ['rev-parse', '--quiet', '--verify', targetRef], opts, 1),
        ]);
        if (fresh.code !== head.code || fresh.stdout !== head.stdout ||
            source.stdout.trim() !== workSha || target.stdout.trim() !== targetSha) return CONFLICT;
      }
      throw new GitCommandError(['update-ref', '--stdin'], transaction.exit);
    }
    if (journalCreated && journal) await rm(journal, { force: true });
    return transaction.result ?? CONFLICT;
  } catch (error) {
    if (attemptedCheckout) {
      const published = await reconcileCheckout(repo, checkout);
      if (journalCreated && journal) await rm(journal, { force: true });
      if (published) return DELIVERED;
    } else {
      if (journalCreated && journal) await rm(journal, { force: true });
      if (signal?.aborted && (error === signal.reason ||
          (error instanceof GitCommandError && error.result.failure === 'aborted'))) return ABORTED;
    }
    throw error;
  }
}
