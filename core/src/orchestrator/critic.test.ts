import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { Availability } from '../models/availability.ts';
import { decideOnObjections, runCritic } from './critic.ts';

const MODELS: ModelProfile[] = [
  { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['design', 'review'], costTier: 3, speedTier: 2 },
  { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
  { id: 'gemini-pro', channel: 'agy', model: 'gemini-2.5-pro-high', strengths: ['review'], costTier: 1, speedTier: 2 },
];

describe('critic agent & objection decisions (T1.9)', () => {
  it('critic is never the author and runs in read-only sandbox', async () => {
    const avail = new Availability();
    const runner = new FakeRunner({
      'claude-opus': [
        { json: { objections: [{ severity: 'high', text: 'SQL injection risk' }], nonBlockingNotes: [] } },
      ],
      'gemini-pro': [{ json: { objections: [], nonBlockingNotes: [] } }],
    });

    const res = await runCritic({
      stage: 'requirement',
      subject: 'diff content',
      author: 'gpt-codex',
      allowed: MODELS,
      runner,
      rng: () => 0.0,
      cwd: '/tmp/ws',
      availability: avail,
    });

    expect(res.critic).toBe('claude-opus');
    expect(res.critic).not.toBe('gpt-codex');
    expect(res.objections).toEqual([{ severity: 'high', text: 'SQL injection risk' }]);
    expect(runner.calls[0]?.sandbox).toBe('read-only');
  });

  it('no objections means no main agent call', async () => {
    const runner = new FakeRunner({});
    const decision = await decideOnObjections({
      main: MODELS[0]!,
      objections: [],
      runner,
      cwd: '/tmp/ws',
    });
    expect(decision.decision).toBe('ignore');
    expect(runner.calls).toHaveLength(0);
  });

  it('invalid critic output is ignored without throwing', async () => {
    const avail = new Availability();
    const runner = new FakeRunner({
      'gemini-pro': ['completely broken non-json'],
    });
    const res = await runCritic({
      stage: 'requirement',
      subject: 'diff',
      author: 'gpt-codex',
      allowed: [MODELS[1]!, MODELS[2]!],
      runner,
      rng: () => 0.5,
      cwd: '/tmp/ws',
      availability: avail,
    });
    expect(res.critic).toBe('gemini-pro');
    expect(res.objections).toEqual([]);
    expect(res.nonBlockingNotes).toEqual([]);
    expect(res.failureKind).toBe('invalid_output');
    expect(res.invalidOutput).toBe(true);
  });

  it('distinguishes timeout/unavailable/failed from invalid_output and injects risk signals, acceptance, and nonBlockingNotes', async () => {
    const avail = new Availability();
    const runner = new FakeRunner({
      'gemini-pro': [
        { error: 'timeout', diagnostic: 'dsh: flush on a closed handle' },
        { error: 'failed', diagnostic: 'dsh: NO_ADAPTER' },
        {
          json: {
            objections: [],
            nonBlockingNotes: ['Optional: extract helper for readability'],
          },
        },
      ],
    });

    const timedOut = await runCritic({
      stage: 'requirement',
      subject: 'diff content',
      acceptance: ['Must keep board single-connected'],
      riskSignals: [
        { kind: 'package_scripts_modified', file: 'package.json', detail: 'modified scripts.test' },
      ],
      author: 'gpt-codex',
      allowed: [MODELS[1]!, MODELS[2]!],
      runner,
      rng: () => 0.5,
      cwd: '/tmp/ws',
      availability: avail,
    });
    expect(timedOut.failureKind).toBe('timeout');
    expect(timedOut.invalidOutput).toBeUndefined();
    expect(runner.calls[0]?.prompt.startsWith('[Deterministic Risk Signals]')).toBe(true);
    expect(runner.calls[0]?.prompt).toContain('Must keep board single-connected');

    const failed = await runCritic({
      stage: 'requirement',
      subject: 'diff content',
      author: 'gpt-codex',
      allowed: [MODELS[1]!, MODELS[2]!],
      runner,
      rng: () => 0.5,
      cwd: '/tmp/ws',
      availability: avail,
    });
    expect(failed.failureKind).toBe('failed');
    expect(failed.invalidOutput).toBeUndefined();

    const passedWithNotes = await runCritic({
      stage: 'requirement',
      subject: 'diff content',
      author: 'gpt-codex',
      allowed: [MODELS[1]!, MODELS[2]!],
      runner,
      rng: () => 0.5,
      cwd: '/tmp/ws',
      availability: avail,
    });
    expect(passedWithNotes.failureKind).toBeUndefined();
    expect(passedWithNotes.objections).toEqual([]);
    expect(passedWithNotes.nonBlockingNotes).toEqual(['Optional: extract helper for readability']);
  });
});
