import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Requirement } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { diffLines, WorktreeEvidence } from './worktree-evidence.tsx';

const sampleRequirement: Requirement = {
  id: 'req-diff-blank',
  projectId: 'proj-1',
  title: 'Verify blank line numbering',
  detail: '',
  kind: 'code',
  acceptance: [],
  highRisk: false,
  status: 'running',
  phase: 'reviewing',
  phasePayload: {},
  ord: 1,
  merged: false,
  createdAt: 1,
};

describe('WorktreeEvidence blank context line handling', () => {
  it('treats empty lines inside unified diff hunks as context lines with zero line-number drift', async () => {
    const patchWithBlankEmpty = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,5 +1,5 @@',
      ' const a = 1;',
      '',
      '-const b = 2;',
      '+const b = 3;',
      '',
      ' export const total = a + b;',
    ].join('\n');

    const rpc = {
      call: vi.fn(async (method: string) => {
        if (method === 'requirements.diff') {
          return {
            ok: true,
            baseSha: 'a'.repeat(40),
            headSha: 'b'.repeat(40),
            path: 'src/app.ts',
            patch: patchWithBlankEmpty,
            truncated: false,
          };
        }
        if (method === 'worktrees.resolve') {
          return { ok: false, reason: 'worktree_missing', message: 'missing' };
        }
        throw new Error(`Unexpected RPC method: ${method}`);
      }),
    } as unknown as DesktopRpcClient;

    render(
      <WorktreeEvidence
        rpc={rpc}
        requirement={sampleRequirement}
        evidence={{
          ok: true,
          checkout: null,
          candidate: {
            baseSha: 'a'.repeat(40),
            headSha: 'b'.repeat(40),
            unavailable: false,
            truncated: false,
            files: [{ path: 'src/app.ts', added: 1, deleted: 1 }],
          },
          events: [],
        }}
        calls={[]}
        editors={[]}
        jump={{ target: { path: 'src/app.ts', line: 5 }, sequence: 1 }}
        refresh={async () => {}}
      />,
    );

    const region = await screen.findByRole('region', { name: '候选差异 src/app.ts' });
    const highlighted = region.querySelector('[data-highlight="true"]');
    expect(highlighted).not.toBeNull();
    expect(highlighted?.textContent).toContain('export const total = a + b;');
    const spans = highlighted?.querySelectorAll(':scope > span');
    expect(spans?.[0]?.textContent).toBe('5');
    expect(spans?.[1]?.textContent).toBe('5');

    const rows = diffLines(patchWithBlankEmpty).filter(row => row.kind !== 'meta' && row.kind !== 'hunk');
    expect(rows.map(row => ({ kind: row.kind, before: row.before, after: row.after }))).toEqual([
      { kind: 'context', before: 1, after: 1 },
      { kind: 'context', before: 2, after: 2 },
      { kind: 'remove', before: 3, after: undefined },
      { kind: 'add', before: undefined, after: 3 },
      { kind: 'context', before: 4, after: 4 },
      { kind: 'context', before: 5, after: 5 },
    ]);
  });

  it('renders execution log events with a direct <summary> inside <details> and displays payload details', () => {
    const rpc = { call: vi.fn() } as unknown as DesktopRpcClient;
    render(
      <WorktreeEvidence
        rpc={rpc}
        requirement={sampleRequirement}
        evidence={{
          ok: true,
          checkout: null,
          candidate: null,
          events: [
            { id: 'ev-1', projectId: 'proj-1', requirementId: sampleRequirement.id, type: 'review.verdict', payload: { verdict: 'pass' }, createdAt: 1000 },
            { id: 'ev-2', projectId: 'proj-1', requirementId: sampleRequirement.id, type: 'phase.changed', payload: {}, createdAt: 2000 },
          ],
        }}
        calls={[]}
        editors={[]}
        jump={null}
        refresh={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /执行记录/ }));
    const verdict = screen.getByText('review.verdict');
    const summary = verdict.closest('summary');
    expect(summary).not.toBeNull();
    expect(summary?.parentElement?.tagName).toBe('DETAILS');
    expect(screen.getByText(/"verdict": "pass"/)).toBeInTheDocument();
    expect(screen.getByText('phase.changed').closest('details')).toBeNull();
  });
});
