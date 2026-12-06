import type { DiffRiskSignal, DiffRiskSignalKind } from '@ensem/shared';
import type { ManifestRevisionPair } from './git-exec.ts';

export interface DiffRiskScanResult {
  signals: DiffRiskSignal[];
  /** 是否修改了门禁脚本或编译/测试/Lint 配置（对非 chore/test 需求自动升级触发独立挑刺）。 */
  escalatesCritic: boolean;
}

const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__\/.+\.[cm]?[jt]sx?|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/i;
const PACKAGE_JSON_RE = /(?:^|\/)package\.json$/i;
const TOOLING_CONFIG_RE =
  /(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|vitest\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s|playwright\.config\.[cm]?[jt]s|cypress\.config\.[cm]?[jt]s|eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.[^/]+)?|biome\.jsonc?|\.oxlintrc\.json)$/i;
const TEST_SKIP_OR_ONLY_RE =
  /\b(?:it|test|describe|suite|context)\s*\.\s*(?:skip|only|todo)\s*\(|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/;
const SUPPRESSION_DIRECTIVE_RE =
  /@ts-(?:ignore|expect-error|nocheck)\b|\beslint-disable(?:-next-line|-line)?\b|\bbiome-ignore\b|\boxlint-disable(?:-next-line|-line)?\b/;

const PACKAGE_DEP_KEYS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'peerDependenciesMeta',
  'bundledDependencies',
  'bundleDependencies',
  'overrides',
  'resolutions',
] as const;

const PNPM_DEP_SUBKEYS = [
  'overrides',
  'patchedDependencies',
  'packageExtensions',
  'onlyBuiltDependencies',
  'neverBuiltDependencies',
  'ignoredBuiltDependencies',
] as const;

const MAX_SIGNALS = 24;
const MAX_EXCERPT_CHARS = 140;

function trimExcerpt(text: string): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  return clean.length <= MAX_EXCERPT_CHARS ? clean : `${clean.slice(0, MAX_EXCERPT_CHARS - 3)}...`;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function stripABPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(raw);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseDiffHeaderPaths(lines: readonly string[]): { oldPath: string; newPath: string } {
  let oldPath = '';
  let newPath = '';
  for (const line of lines) {
    if (line.startsWith('@@')) break;
    if (line.startsWith('--- ')) {
      const target = line.slice(4).trim();
      if (target !== '/dev/null') oldPath = stripABPrefix(target, 'a/');
    } else if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target !== '/dev/null') newPath = stripABPrefix(target, 'b/');
    } else if (line.startsWith('rename from ')) {
      oldPath = unquoteGitPath(line.slice('rename from '.length));
    } else if (line.startsWith('rename to ')) {
      newPath = unquoteGitPath(line.slice('rename to '.length));
    }
  }
  if (!oldPath && !newPath) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec((lines[0] ?? '').trim());
    oldPath = match?.[1]?.trim() ?? '';
    newPath = match?.[2]?.trim() ?? '';
  }
  return { oldPath, newPath };
}

export function extractChangedPackageJsonPaths(diff: string): string[] {
  if (!diff) return [];
  const found = new Set<string>();
  const sections = diff.split(/^(?=diff --git )/m);
  for (const section of sections) {
    if (!section.startsWith('diff --git ')) continue;
    const lines = section.split('\n');
    const { oldPath, newPath } = parseDiffHeaderPaths(lines);
    for (const p of [newPath, oldPath]) {
      if (p && PACKAGE_JSON_RE.test(p)) {
        found.add(p);
      }
    }
  }
  return [...found];
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => jsonEqual(item, b[idx]));
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k], b[k]));
  }
  return false;
}

function diffRecordKeys(beforeVal: unknown, afterVal: unknown, prefix = ''): string[] {
  const beforeRec = isPlainRecord(beforeVal) ? beforeVal : undefined;
  const afterRec = isPlainRecord(afterVal) ? afterVal : undefined;
  if (!beforeRec && !afterRec) {
    return jsonEqual(beforeVal, afterVal) ? [] : [prefix || '(root)'];
  }
  const allKeys = new Set([
    ...Object.keys(beforeRec ?? {}),
    ...Object.keys(afterRec ?? {}),
  ]);
  const changed: string[] = [];
  for (const key of allKeys) {
    const bVal = beforeRec?.[key];
    const aVal = afterRec?.[key];
    if (!jsonEqual(bVal, aVal)) {
      changed.push(prefix ? `${prefix}.${key}` : key);
    }
  }
  return changed;
}

function summarizeKeyList(keys: readonly string[]): string {
  const shown = keys.slice(0, 6).join(', ');
  return keys.length > 6 ? `${shown}, +${keys.length - 6} more` : shown;
}

function inspectPackageJsonFromManifests(
  file: string,
  pair: ManifestRevisionPair,
  pushSignal: (kind: DiffRiskSignalKind, file: string, detail: string) => void,
): { touchedScripts: boolean } {
  if (pair.before === undefined && pair.after === undefined) {
    pushSignal(
      'package_scripts_modified',
      file,
      'Modified package.json without manifest snapshot (conservative fail-safe)',
    );
    return { touchedScripts: true };
  }
  let beforeObj: Record<string, unknown> = {};
  let afterObj: Record<string, unknown> = {};
  try {
    if (pair.before !== undefined) {
      const parsed = JSON.parse(pair.before) as unknown;
      if (!isPlainRecord(parsed)) throw new Error('not an object');
      beforeObj = parsed;
    }
    if (pair.after !== undefined) {
      const parsed = JSON.parse(pair.after) as unknown;
      if (!isPlainRecord(parsed)) throw new Error('not an object');
      afterObj = parsed;
    }
  } catch {
    pushSignal('package_scripts_modified', file, 'Invalid or non-object JSON in modified package.json');
    return { touchedScripts: true };
  }

  const changedScripts = diffRecordKeys(beforeObj.scripts, afterObj.scripts);
  const touchedScripts = changedScripts.length > 0;
  if (touchedScripts) {
    pushSignal(
      'package_scripts_modified',
      file,
      `Modified package.json scripts (${summarizeKeyList(changedScripts)})`,
    );
  }

  const changedDeps: string[] = [];
  for (const depField of PACKAGE_DEP_KEYS) {
    changedDeps.push(...diffRecordKeys(beforeObj[depField], afterObj[depField]));
  }
  const beforePnpm = isPlainRecord(beforeObj.pnpm) ? beforeObj.pnpm : undefined;
  const afterPnpm = isPlainRecord(afterObj.pnpm) ? afterObj.pnpm : undefined;
  if (beforePnpm || afterPnpm) {
    for (const sub of PNPM_DEP_SUBKEYS) {
      changedDeps.push(...diffRecordKeys(beforePnpm?.[sub], afterPnpm?.[sub], `pnpm.${sub}`));
    }
  }
  if (changedDeps.length > 0) {
    pushSignal(
      'package_dependencies_modified',
      file,
      `Modified package.json dependencies (${summarizeKeyList(changedDeps)})`,
    );
  }

  return { touchedScripts };
}

export function scanDiffRiskSignals(
  diff: string,
  changedManifests?: Readonly<Record<string, ManifestRevisionPair>>,
): DiffRiskScanResult {
  if (!diff) return { signals: [], escalatesCritic: false };

  const signals: DiffRiskSignal[] = [];
  const seenKeys = new Set<string>();
  let escalatesCritic = false;

  const pushSignal = (kind: DiffRiskSignalKind, file: string, detail: string) => {
    const dedupKey = `${kind}:${file}:${detail}`;
    if (seenKeys.has(dedupKey) || signals.length >= MAX_SIGNALS) return;
    seenKeys.add(dedupKey);
    signals.push({ kind, file, detail });
  };

  const sections = diff.split(/^(?=diff --git )/m);
  for (const section of sections) {
    if (!section.startsWith('diff --git ')) continue;
    const lines = section.split('\n');
    const { oldPath, newPath } = parseDiffHeaderPaths(lines);
    const isDeleted = lines.some(
      (l) => l.startsWith('deleted file mode ') || l.trim() === '+++ /dev/null',
    );
    const effectivePath = isDeleted ? oldPath || newPath : newPath || oldPath;
    if (!effectivePath) continue;

    if (isDeleted && TEST_FILE_RE.test(effectivePath)) {
      pushSignal('test_file_deleted', effectivePath, 'Deleted existing test file');
      escalatesCritic = true;
      continue;
    }

    if (PACKAGE_JSON_RE.test(effectivePath)) {
      const manifestPair =
        changedManifests?.[effectivePath] ??
        (oldPath ? changedManifests?.[oldPath] : undefined);
      if (manifestPair) {
        const pkg = inspectPackageJsonFromManifests(effectivePath, manifestPair, pushSignal);
        if (pkg.touchedScripts) escalatesCritic = true;
      } else {
        pushSignal(
          'package_scripts_modified',
          effectivePath,
          'Modified package.json without manifest snapshot (conservative fail-safe)',
        );
        escalatesCritic = true;
      }
    }

    if (TOOLING_CONFIG_RE.test(effectivePath)) {
      pushSignal(
        'tooling_config_modified',
        effectivePath,
        'Modified compiler, test-runner, or linter configuration',
      );
      escalatesCritic = true;
    }

    for (const line of lines) {
      if (!line.startsWith('+') || line.startsWith('+++ ')) continue;
      if (TEST_SKIP_OR_ONLY_RE.test(line)) {
        pushSignal(
          'test_skip_or_only_added',
          effectivePath,
          `Added test skip/only/todo marker: ${trimExcerpt(line.slice(1))}`,
        );
      }
      if (SUPPRESSION_DIRECTIVE_RE.test(line)) {
        pushSignal(
          'type_or_lint_suppression_added',
          effectivePath,
          `Added type/lint suppression directive: ${trimExcerpt(line.slice(1))}`,
        );
      }
    }
  }

  return { signals, escalatesCritic };
}

export function formatDiffRiskSignalsForPrompt(signals: readonly DiffRiskSignal[]): string {
  if (signals.length === 0) return '';
  const bulletLines = signals.map((s) => `- [${s.kind}] ${s.file}: ${s.detail}`);
  return [
    '[Deterministic Risk Signals]',
    '以下风险信号由调度器扫描全量未截断 Diff 自动提取，请重点核查是否存在绕过测试、弱化类型/门禁或未授权依赖变更：',
    ...bulletLines,
  ].join('\n');
}
