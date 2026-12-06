import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSuperpowersGuidance } from './superpowers.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('loadSuperpowersGuidance (T2.5)', () => {
  it('reads optional ~/.agents/skills override with bounded chars and strips frontmatter', () => {
    const skillsDir = makeTempDir('ensem-skills-');
    const brainDir = join(skillsDir, 'brainstorming');
    mkdirSync(brainDir, { recursive: true });
    writeFileSync(
      join(brainDir, 'SKILL.md'),
      [
        '---',
        'name: brainstorming',
        'description: Explore designs first',
        '---',
        '# Brainstorming',
        'Always compare 2-3 approaches.',
        'X'.repeat(500),
      ].join('\n'),
    );

    const res = loadSuperpowersGuidance('brainstorming', { skillsDir, maxChars: 120 });
    expect(res.source).toBe('local-skill');
    expect(res.skillPath).toBe(join(brainDir, 'SKILL.md'));
    expect(res.installHint).toBeUndefined();
    expect(res.text).toContain('<incubation_methodology source="local-skill">');
    expect(res.text).toContain('Always compare 2-3 approaches.');
    expect(res.text).not.toContain('description: Explore designs first');
    expect(res.text).toContain('JSON Schema');
    expect(res.text.length).toBeLessThan(600);
  });

  it('falls back to built-in two-stage protocol with non-blocking install hint when absent', () => {
    const emptyDir = makeTempDir('ensem-skills-empty-');
    const brain = loadSuperpowersGuidance('brainstorming', { skillsDir: emptyDir });
    const plan = loadSuperpowersGuidance('writing-plans', { skillsDir: emptyDir });

    expect(brain.source).toBe('builtin');
    expect(brain.installHint).toContain('npx skills add obra/superpowers');
    expect(brain.text).toContain('designSpec');

    expect(plan.source).toBe('builtin');
    expect(plan.installHint).toContain('npx skills add obra/superpowers');
    expect(plan.text).toContain('DRY');
    expect(plan.text).toContain('TDD');

    // Keep core/src/skills/superpowers.ts a thin <= 50-line adapter.
    const srcLines = readFileSync(new URL('./superpowers.ts', import.meta.url), 'utf8').split('\n').length;
    expect(srcLines).toBeLessThanOrEqual(50);
  });
});
