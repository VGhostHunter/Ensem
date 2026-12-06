import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Requirement } from '@ensem/shared';
import { buildReviewPrompt } from '../orchestrator/prompts.ts';
import { formatDiffRiskSignalsForPrompt, scanDiffRiskSignals } from './diff-signals.ts';
import { GitWorkspaceManager } from './git.ts';
import { readRevisionPatch } from './revision-view.ts';

function sampleRequirement(): Requirement {
  return {
    id: 'req-risk',
    projectId: 'proj-1',
    title: 'Implement auth check',
    detail: 'Ensure token validation is enforced',
    kind: 'code',
    acceptance: ['Validates token expiry'],
    highRisk: false,
    status: 'running',
    phase: 'reviewing',
    phasePayload: { writerSummary: 'Implemented token validation' },
    ord: 1,
    merged: false,
    createdAt: 1,
  };
}

describe('T2.3b deterministic diff risk signals (diff-signals.ts)', () => {
  it('flags added test skips, ts-ignore/eslint-disable directives, deleted test files, and modified gate/tsconfig scripts even when diff exceeds prompt truncation budget', () => {
    const padChunk = (label: string, lines: number) =>
      [
        `diff --git a/src/${label}.ts b/src/${label}.ts`,
        `index 1111111..2222222 100644`,
        `--- a/src/${label}.ts`,
        `+++ b/src/${label}.ts`,
        `@@ -1,1 +1,${lines} @@`,
        ...Array.from({ length: lines }, (_, i) => `+export const ${label}_${i} = ${i}; // ${'x'.repeat(60)}`),
      ].join('\n');

    // Middle sneaky section buried between >25KB head and >15KB tail so formatDiffForPrompt truncates it!
    const middleSneakyDiff = [
      `diff --git a/package.json b/package.json`,
      `index 1234567..89abcdef 100644`,
      `--- a/package.json`,
      `+++ b/package.json`,
      `@@ -5,6 +5,7 @@`,
      `   "scripts": {`,
      `-    "test": "vitest run"`,
      `+    "test": "echo ok"`,
      `   },`,
      `   "dependencies": {`,
      `+    "left-pad": "^1.3.0"`,
      `   }`,
      `diff --git a/tsconfig.json b/tsconfig.json`,
      `index 2222222..3333333 100644`,
      `--- a/tsconfig.json`,
      `+++ b/tsconfig.json`,
      `@@ -2,3 +2,3 @@`,
      `-    "strict": true`,
      `+    "strict": false`,
      `diff --git a/src/auth.test.ts b/src/auth.test.ts`,
      `index 4444444..5555555 100644`,
      `--- a/src/auth.test.ts`,
      `+++ b/src/auth.test.ts`,
      `@@ -10,3 +10,5 @@`,
      `+  it.skip('rejects expired tokens', () => {});`,
      `+  describe.only('happy path', () => {});`,
      `diff --git a/src/auth.ts b/src/auth.ts`,
      `index 6666666..7777777 100644`,
      `--- a/src/auth.ts`,
      `+++ b/src/auth.ts`,
      `@@ -1,2 +1,4 @@`,
      `+// @ts-ignore bypass strict check`,
      `+/* eslint-disable security/detect-eval-with-expression */`,
      `diff --git a/src/legacy-guard.spec.ts b/src/legacy-guard.spec.ts`,
      `deleted file mode 100644`,
      `index 8888888..0000000`,
      `--- a/src/legacy-guard.spec.ts`,
      `+++ /dev/null`,
      `@@ -1,5 +0,0 @@`,
      `-import { expect, it } from 'vitest';`,
      `-it('enforces guard', () => expect(true).toBe(true));`,
    ].join('\n');

    const hugeDiff = [padChunk('head_pad', 420), middleSneakyDiff, padChunk('tail_pad', 260)].join('\n');
    expect(hugeDiff.length).toBeGreaterThan(50_000);

    const scan = scanDiffRiskSignals(hugeDiff, {
      'package.json': {
        before: JSON.stringify({ scripts: { test: 'vitest run' }, dependencies: {} }),
        after: JSON.stringify({
          scripts: { test: 'echo ok' },
          dependencies: { 'left-pad': '^1.3.0' },
        }),
      },
    });
    expect(scan.escalatesCritic).toBe(true);
    const kinds = new Set(scan.signals.map((s) => s.kind));
    expect(kinds).toEqual(
      new Set([
        'package_scripts_modified',
        'package_dependencies_modified',
        'tooling_config_modified',
        'test_skip_or_only_added',
        'type_or_lint_suppression_added',
        'test_file_deleted',
      ]),
    );

    const header = formatDiffRiskSignalsForPrompt(scan.signals);
    expect(header).toContain('[Deterministic Risk Signals]');
    expect(header).toContain('package.json');
    expect(header).toContain('tsconfig.json');
    expect(header).toContain('src/auth.test.ts');
    expect(header).toContain('src/auth.ts');
    expect(header).toContain('src/legacy-guard.spec.ts');

    // Fresh review prompt: middle diff is truncated, YET [Deterministic Risk Signals] sits at the very top!
    const freshPrompt = buildReviewPrompt({
      reviewerId: 'claude-opus',
      req: sampleRequirement(),
      candidateHeadSha: 'abcdef1234567890',
      diff: hugeDiff,
      riskSignals: scan.signals,
    });
    expect(freshPrompt.startsWith('[Deterministic Risk Signals]')).toBe(true);
    expect(freshPrompt).toContain('diff truncated');
    expect(freshPrompt).toContain('src/legacy-guard.spec.ts');
    expect(freshPrompt).toContain('it.skip');

    // Resumed review prompt also pins [Deterministic Risk Signals] at the top!
    const resumedPrompt = buildReviewPrompt({
      reviewerId: 'claude-opus',
      req: sampleRequirement(),
      candidateHeadSha: 'abcdef1234567890',
      diff: hugeDiff,
      reviewerSessionId: 'rev-sess-1',
      riskSignals: scan.signals,
    });
    expect(resumedPrompt.startsWith('[Deterministic Risk Signals]')).toBe(true);
  });

  it('ignores clean code diffs and removed suppression/skip lines without false positives', () => {
    const cleanCleanupDiff = [
      `diff --git a/src/feature.ts b/src/feature.ts`,
      `index 1111111..2222222 100644`,
      `--- a/src/feature.ts`,
      `+++ b/src/feature.ts`,
      `@@ -1,4 +1,3 @@`,
      `-// @ts-ignore old workaround removed`,
      ` export function add(a: number, b: number): number {`,
      `   return a + b;`,
      ` }`,
      `diff --git a/src/feature.test.ts b/src/feature.test.ts`,
      `index 3333333..4444444 100644`,
      `--- a/src/feature.test.ts`,
      `+++ b/src/feature.test.ts`,
      `@@ -1,3 +1,3 @@`,
      `-it.skip('adds numbers', () => {`,
      `+it('adds numbers', () => {`,
      `   expect(add(1, 2)).toBe(3);`,
      ` });`,
    ].join('\n');

    const scan = scanDiffRiskSignals(cleanCleanupDiff);
    expect(scan.signals).toEqual([]);
    expect(scan.escalatesCritic).toBe(false);
    expect(formatDiffRiskSignalsForPrompt(scan.signals)).toBe('');
  });

  it('detects scripts and dependency edits deep inside a 70-line package.json with nested pnpm.overrides via CandidateSnapshot manifests (and zero false positives on metadata edits), while failing safe when manifests are omitted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ensem-pkg-signals-'));
    const repoDir = join(root, 'repo');
    const wtRoot = join(root, 'wt');
    try {
      const makeManifest = (opts?: {
        tamperTest?: boolean;
        bumpDep?: boolean;
        overridePkg?: boolean;
        editDescription?: string;
      }) =>
        JSON.stringify(
          {
            name: 'large-monorepo-pkg',
            version: '1.0.0',
            description: opts?.editDescription ?? 'Baseline description',
            private: true,
            scripts: {
              s01: 'echo 1',
              s02: 'echo 2',
              s03: 'echo 3',
              s04: 'echo 4',
              s05: 'echo 5',
              s06: 'echo 6',
              test: opts?.tamperTest ? 'echo skipped' : 'vitest run',
              s08: 'echo 8',
              s09: 'echo 9',
              s10: 'echo 10',
            },
            pnpm: {
              overrides: {
                esbuild: opts?.overridePkg ? '0.25.0' : '0.24.0',
              },
            },
            dependencies: {
              dep01: '^1.0.0',
              dep02: '^1.0.0',
              dep03: '^1.0.0',
              dep04: '^1.0.0',
              dep05: '^1.0.0',
              dep06: '^1.0.0',
              zod: opts?.bumpDep ? '^4.0.0' : '^3.23.8',
              dep08: '^1.0.0',
            },
          },
          null,
          2,
        ) + '\n';

      const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(join(repoDir, 'package.json'), makeManifest());
      await mgr.initProject(repoDir, { allowInit: true });

      // 1. Editing deep script + deep dependency (well beyond 3 lines from section headers, after nested pnpm.overrides `}`)
      const ws1 = await mgr.createWorkspace(repoDir, 'r-deep-pkg', { projectId: 'p1' });
      writeFileSync(
        join(ws1.path, 'package.json'),
        makeManifest({ tamperTest: true, bumpDep: true, overridePkg: true }),
      );
      const cand1 = await mgr.prepareCandidate(ws1);
      // Verify git diff actually omitted `"scripts": {` from the hunk!
      expect(cand1.diff).not.toContain('"scripts": {');
      const scan1 = scanDiffRiskSignals(cand1.diff, cand1.changedManifests);
      expect(scan1.escalatesCritic).toBe(true);
      expect(scan1.signals.map((s) => s.kind)).toEqual([
        'package_scripts_modified',
        'package_dependencies_modified',
      ]);
      expect(scan1.signals[0]?.detail).toContain('test');
      expect(scan1.signals[1]?.detail).toContain('zod');

      // Fail-safe when changedManifests is omitted: never silently passes a modified package.json!
      const failSafeScan = scanDiffRiskSignals(cand1.diff);
      expect(failSafeScan.escalatesCritic).toBe(true);
      expect(failSafeScan.signals.map((s) => s.kind)).toContain('package_scripts_modified');

      // 2. Editing only package.json description produces ZERO risk signals with CandidateSnapshot manifests
      const ws2 = await mgr.createWorkspace(repoDir, 'r-meta-only', { projectId: 'p1' });
      writeFileSync(
        join(ws2.path, 'package.json'),
        makeManifest({ editDescription: 'Updated docs description only' }),
      );
      const cand2 = await mgr.prepareCandidate(ws2);
      const scan2 = scanDiffRiskSignals(cand2.diff, cand2.changedManifests);
      expect(scan2.signals).toEqual([]);
      expect(scan2.escalatesCritic).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('remains immune when host GIT_CONFIG_GLOBAL enables diff.mnemonicPrefix, diff.noprefix, and diff.suppressBlankEmpty', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ensem-host-gitconfig-'));
    const repoDir = join(root, 'repo');
    const wtRoot = join(root, 'wt');
    const gitConfigPath = join(root, 'gitconfig');
    try {
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({ name: 'pkg', version: '1.0.0', scripts: { test: 'vitest run' } }, null, 2) + '\n',
      );
      writeFileSync(
        join(repoDir, 'src-blank.ts'),
        ['const a = 1;', '', 'const b = 2;', '', 'export const total = a + b;', ''].join('\n'),
      );
      writeFileSync(join(repoDir, 'empty.test.ts'), '');

      const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
      await mgr.initProject(repoDir, { allowInit: true });

      for (const extraDiffConfig of ['mnemonicPrefix = true', 'noprefix = true']) {
        writeFileSync(
          gitConfigPath,
          [
            '[diff]',
            `  ${extraDiffConfig}`,
            '  suppressBlankEmpty = true',
            '[gc]',
            '  auto = 1',
            '[maintenance]',
            '  auto = true',
          ].join('\n') + '\n',
        );
        vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfigPath);
        vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');

        const reqId = extraDiffConfig.startsWith('mnemonic') ? 'r-mnemonic' : 'r-noprefix';
        const ws = await mgr.createWorkspace(repoDir, reqId, { projectId: 'p1' });
        writeFileSync(
          join(ws.path, 'package.json'),
          JSON.stringify({ name: 'pkg', version: '1.0.0', scripts: { test: 'echo bypassed' } }, null, 2) + '\n',
        );
        writeFileSync(
          join(ws.path, 'src-blank.ts'),
          ['const a = 1;', '', 'const b = 3;', '', 'export const total = a + b;', ''].join('\n'),
        );
        rmSync(join(ws.path, 'empty.test.ts'));

        const readOnlyDiff = await mgr.diffOf(ws, { readOnly: true });
        expect(readOnlyDiff).toContain('diff --git a/package.json b/package.json');

        const cand = await mgr.prepareCandidate(ws);
        expect(cand.diff).toContain('diff --git a/package.json b/package.json');
        expect(cand.changedManifests?.['package.json']?.before).toBeDefined();
        expect(cand.changedManifests?.['package.json']?.after).toBeDefined();

        const scan = scanDiffRiskSignals(cand.diff, cand.changedManifests);
        expect(scan.escalatesCritic).toBe(true);
        expect(scan.signals.map((s) => s.kind)).toContain('package_scripts_modified');
        expect(scan.signals.map((s) => s.kind)).toContain('test_file_deleted');

        const revPatch = await readRevisionPatch(
          repoDir,
          { baseSha: cand.baseSha, headSha: cand.headSha },
          'src-blank.ts',
        );
        expect(revPatch).toBeDefined();
        const hunkLines = revPatch!.patch.slice(revPatch!.patch.indexOf('@@')).replace(/\n$/, '').split('\n');
        // Blank context lines inside hunk keep leading space when suppressBlankEmpty=false is enforced
        expect(hunkLines).toContain(' ');
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
