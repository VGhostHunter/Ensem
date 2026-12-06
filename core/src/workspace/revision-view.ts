import type { WorkspaceApi } from './git.ts';
import { runGitRaw } from './git-exec.ts';

const revisionEnvironment = {
  GIT_LITERAL_PATHSPECS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
};
const commitHash = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const maxPatchChars = 240_000;

export interface RevisionPair {
  baseSha: string;
  headSha: string;
}

export function validRevision(revision: RevisionPair): boolean {
  return commitHash.test(revision.baseSha) && commitHash.test(revision.headSha);
}

function revisionDiff(dir: string, revision: RevisionPair, format: string[], path?: string) {
  return runGitRaw(dir, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--submodule=short',
    ...format, revision.baseSha + '^{commit}', revision.headSha + '^{commit}', '--',
    ...(path === undefined ? [] : [path]),
  ], revisionEnvironment, { timeoutMs: 5000 });
}

export async function changedRevisionFiles(dir: string, revision: RevisionPair, path?: string) {
  if (!validRevision(revision)) return undefined;
  const result = await revisionDiff(dir, revision, ['--numstat', '-z'], path);
  if (!result.ok) return undefined;
  return result.stdout.split('\0').flatMap((entry) => {
    const match = /^([0-9]+|-)\t([0-9]+|-)\t([\s\S]+)$/.exec(entry);
    return match ? [{
      path: match[3]!, added: match[1] === '-' ? null : Number(match[1]),
      deleted: match[2] === '-' ? null : Number(match[2]),
    }] : [];
  });
}

export async function readRevisionPatch(dir: string, revision: RevisionPair, path: string) {
  if (!validRevision(revision)) return undefined;
  const result = await revisionDiff(dir, revision, ['--patch', '--unified=3'], path);
  if (!result.ok) return undefined;
  return { patch: result.stdout.slice(0, maxPatchChars), truncated: result.stdout.length > maxPatchChars };
}

export async function readRegisteredCheckout(
  workspace: WorkspaceApi | undefined, dir: string, requirementId: string, projectId: string,
) {
  const options = { projectId };
  const resolved = await workspace?.resolveWorkspace?.(dir, requirementId, options);
  if (!resolved?.ok) return null;
  const [head, draft] = await Promise.all([
    runGitRaw(resolved.path, ['rev-parse', '--verify', 'HEAD'], undefined, { timeoutMs: 2000 }),
    workspace?.inspectWorkspaceDraft?.(dir, requirementId, options),
  ]);
  return {
    path: resolved.path, branch: resolved.branch,
    headSha: head.ok ? head.stdout.trim() : null,
    state: draft?.state === 'clean' || draft?.state === 'draft' ? draft.state : 'unverified' as const,
  };
}
