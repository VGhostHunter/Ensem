import { expect, it, vi } from 'vitest';
import { deriveRequirementTitle } from '../store/fast-plan.ts';
import type { CliApplication } from './cli.ts';
import { runCli } from './cli.ts';

it('parses fast requirement options in order (including --title) and rejects options without fast', async () => {
  const submitRequest = vi.fn(async () => ({ status: 'empty_request' as const }));
  const app = {
    getTargetProject: () => ({ id: 'project' }),
    onInboxChange: () => () => {},
    submitRequest,
  } as unknown as CliApplication;
  await runCli(['run', '--fast', '--title', 'Obstacle core rules', '--kind', 'test', '--accept', 'first', '--accept', 'second',
    '--writers', 'one,two', '--reviewers', 'three,four', 'Write tests'], { app, stdout: () => {}, stderr: () => {} });
  expect(submitRequest).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Obstacle core rules',
    text: 'Write tests',
    kind: 'test',
    acceptance: ['first', 'second'],
    modelPlan: { writers: ['one', 'two'], reviewers: ['three', 'four'] },
  }));
  submitRequest.mockClear();
  expect(await runCli(['run', '--kind', 'test', 'Write tests'], { app, stdout: () => {}, stderr: () => {} })).toBe(1);
  expect(await runCli(['run', '--title', 'No fast flag', 'Write tests'], { app, stdout: () => {}, stderr: () => {} })).toBe(1);
  expect(await runCli(['run', '--fast', '--title', 'One', '--title', 'Two', 'Write tests'], { app, stdout: () => {}, stderr: () => {} })).toBe(1);
  expect(submitRequest).not.toHaveBeenCalled();
});

it('derives clean titles on first line, avoids unclosed brackets, and validates explicit titles', () => {
  const trial6Detail =
    '为 Sample-Game 新增【棋盘障碍模式（Obstacle Layouts）】的核心规则与控制器实现（仅修改 game.js、controller.js，新增 test/obstacles.test.cjs）：\n1. 内置三种布局';
  const derived = deriveRequirementTitle(trial6Detail);
  expect(derived).toBe('为 Sample-Game 新增【棋盘障碍模式（Obstacle Layouts）】的核心规则与控制器实现');
  expect(derived).not.toMatch(/（[^）]*$/);

  expect(deriveRequirementTitle('\n## Add bonus food\n- 35-step TTL')).toBe('Add bonus food');
  expect(
    deriveRequirementTitle(
      'Implement board obstacle layouts for Sample-Game with classic, pillars, and cross modes and complete regression suite',
    ),
  ).toMatch(/^Implement board obstacle layouts.*…$/);
  expect(
    deriveRequirementTitle(
      'Implement board obstacle layouts for Sample-Game with classic, pillars, and cross modes and complete regression suite',
    ).length,
  ).toBeLessThanOrEqual(80);
  expect(deriveRequirementTitle('Long body text', '  Explicit\n  Title  ')).toBe('Explicit Title');
  expect(() => deriveRequirementTitle('Body', '   ')).toThrow(/non-empty/i);
  expect(() => deriveRequirementTitle('Body', 'a'.repeat(121))).toThrow(/at most 120/i);
});
