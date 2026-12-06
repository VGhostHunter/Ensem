import { describe, expect, it } from 'vitest';
import {
  CriticDecisionSchema,
  CriticReportSchema,
  DiscussionTurnSchema,
  IncubationDesignSchema,
  IncubationPlanSchema,
  MainDecisionSchema,
  MainSynthesisSchema,
  QualityScoresSchema,
  RequirementSplitSchema,
  ReviewVerdictSchema,
  SwitchDecisionSchema,
  WriterReportSchema,
  parseOutput,
  toStrictJsonSchema,
} from './schemas.ts';
import { redactSecrets, redactUnknown } from './index.ts';

describe('structured output schemas (T1.2)', () => {
  it('accepts valid payloads and rejects invalid payloads for every schema', () => {
    expect(
      parseOutput(DiscussionTurnSchema, {
        proposal: 'Use SQLite WAL mode',
        critiques: ['Avoid global mutable state'],
        vote: 'agree',
        questionsForUser: [],
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseOutput(DiscussionTurnSchema, {
        proposal: 'x',
        critiques: [],
        vote: 'maybe',
        questionsForUser: [],
      }).ok,
    ).toBe(false);

    expect(
      parseOutput(MainSynthesisSchema, {
        plan: '1. Store\n2. Runner',
        dissent: ['Model B preferred HTTP'],
        questionsForUser: [],
      }),
    ).toMatchObject({ ok: true });
    expect(parseOutput(MainSynthesisSchema, { plan: 123 }).ok).toBe(false);

    expect(
      parseOutput(RequirementSplitSchema, {
        requirements: [
          {
            title: 'Add store',
            detail: 'SQLite tables',
            kind: 'code',
            acceptance: ['pnpm test passes'],
            highRisk: false,
            targetFiles: ['core/src/store/repos.ts'],
            relatedTests: ['core/src/store/repos.test.ts'],
            constraints: ['Keep schema_version compatible'],
          },
        ],
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseOutput(RequirementSplitSchema, {
        requirements: [
          {
            title: 'Missing handoff fields',
            detail: 'SQLite tables',
            kind: 'code',
            acceptance: ['pnpm test passes'],
            highRisk: false,
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      parseOutput(RequirementSplitSchema, {
        requirements: [
          {
            title: 'Invalid freeform kind',
            detail: 'x',
            kind: 'random-unlisted-kind',
            acceptance: ['ok'],
            highRisk: false,
            targetFiles: [],
            relatedTests: [],
            constraints: [],
          },
        ],
      }).ok,
    ).toBe(false);
    expect(parseOutput(RequirementSplitSchema, { requirements: [{ title: 'Missing fields' }] }).ok).toBe(false);

    expect(
      parseOutput(IncubationDesignSchema, {
        designSpec: '# Design\n- Use SQLite',
        summary: 'Core architecture',
        questionsForUser: [],
      }),
    ).toMatchObject({ ok: true });
    expect(parseOutput(IncubationDesignSchema, { designSpec: '', summary: 'x', questionsForUser: [] }).ok).toBe(false);

    expect(
      parseOutput(IncubationPlanSchema, {
        implementationPlan: '# Plan\n1. Task A',
        summary: 'Two tasks',
        questionsForUser: [],
      }),
    ).toMatchObject({ ok: true });
    expect(parseOutput(IncubationPlanSchema, { implementationPlan: '', summary: 'x', questionsForUser: [] }).ok).toBe(false);

    expect(
      parseOutput(WriterReportSchema, {
        summary: 'Implemented store',
        filesTouched: ['core/src/store/repos.ts'],
        questionsForUser: [],
      }),
    ).toMatchObject({ ok: true });
    expect(parseOutput(WriterReportSchema, { summary: 'x' }).ok).toBe(false);

    expect(
      parseOutput(ReviewVerdictSchema, {
        verdict: 'pass',
        score: 5,
        acceptanceChecks: [
          { criterionIndex: 0, met: true, evidence: 'core/src/store/repos.test.ts covers edge cases' },
        ],
        blockingIssues: [],
        nonBlockingNotes: ['Consider extracting a small helper'],
        questionsForUser: [],
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseOutput(ReviewVerdictSchema, {
        verdict: 'uncertain',
        score: 3,
        acceptanceChecks: [
          { criterionIndex: 0, met: false, evidence: 'Ambiguous empty-input behavior in spec' },
        ],
        blockingIssues: [],
        nonBlockingNotes: [],
        questionsForUser: ['Should empty input return 0 or throw RangeError?'],
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseOutput(ReviewVerdictSchema, {
        verdict: 'pass',
        score: 5,
        reasons: ['legacy schema should be rejected'],
      }).ok,
    ).toBe(false);
    expect(
      parseOutput(ReviewVerdictSchema, {
        verdict: 'pass',
        score: 6,
        acceptanceChecks: [],
        blockingIssues: [],
        nonBlockingNotes: [],
        questionsForUser: [],
      }).ok,
    ).toBe(false);

    expect(
      parseOutput(CriticReportSchema, {
        objections: [{ severity: 'high', text: 'Race condition on close' }],
        nonBlockingNotes: ['Consider adding a clarifying comment'],
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseOutput(CriticReportSchema, {
        objections: [],
      }).ok,
    ).toBe(false);
    expect(
      parseOutput(CriticReportSchema, {
        objections: [{ severity: 'critical', text: 'bad enum' }],
        nonBlockingNotes: [],
      }).ok,
    ).toBe(false);

    expect(parseOutput(CriticReportSchema, { objections: [], nonBlockingNotes: ['  '] }).ok).toBe(false);
    expect(parseOutput(SwitchDecisionSchema, { decision: 'CONTINUE', reason: 'Almost done' }).ok).toBe(true);
    expect(parseOutput(SwitchDecisionSchema, { decision: 'ignore', reason: 'Wrong scene' }).ok).toBe(false);
    expect(parseOutput(CriticDecisionSchema, { decision: 'amend', reason: 'Fix valid bug' }).ok).toBe(true);
    expect(parseOutput(MainDecisionSchema, { decision: 'REDO', reason: 'Start clean' }).ok).toBe(true);

    expect(
      parseOutput(QualityScoresSchema, {
        scores: [{ modelId: 'gpt-codex', score: 4, reason: 'Solid code' }],
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseOutput(QualityScoresSchema, {
        scores: [{ modelId: 'gpt-codex', score: 0, reason: 'Out of range' }],
      }).ok,
    ).toBe(false);
  });

  it('toStrictJsonSchema produces strict object schemas compatible with CLI validators', () => {
    const all = [
      DiscussionTurnSchema,
      MainSynthesisSchema,
      IncubationDesignSchema,
      IncubationPlanSchema,
      RequirementSplitSchema,
      WriterReportSchema,
      ReviewVerdictSchema,
      CriticReportSchema,
      SwitchDecisionSchema,
      CriticDecisionSchema,
      MainDecisionSchema,
      QualityScoresSchema,
    ];
    for (const s of all) {
      const jsonSchema = toStrictJsonSchema(s);
      expect(jsonSchema.type).toBe('object');
      expect(jsonSchema.additionalProperties).toBe(false);
      expect(Array.isArray(jsonSchema.required)).toBe(true);
      expect((jsonSchema.required as string[]).length).toBeGreaterThan(0);
    }

    const reviewSchema = toStrictJsonSchema(ReviewVerdictSchema) as {
      properties: {
        acceptanceChecks: {
          items: {
            type: string;
            additionalProperties: boolean;
            required: string[];
            properties: { criterionIndex: Record<string, unknown> };
          };
        };
      };
    };
    const checkItem = reviewSchema.properties.acceptanceChecks.items;
    expect(checkItem.type).toBe('object');
    expect(checkItem.additionalProperties).toBe(false);
    expect(checkItem.required.sort()).toEqual(['criterionIndex', 'evidence', 'met']);
    expect(checkItem.properties.criterionIndex).toEqual({ type: 'integer' });
  });

  it('parseOutput extracts JSON wrapped in a fenced block or surrounding prose', () => {
    const fenced = [
      'Here is my review result:',
      '```json',
      '{"verdict":"reject","score":2,"acceptanceChecks":[{"criterionIndex":0,"met":false,"evidence":"Missing timeout test in runner.test.ts"}],"blockingIssues":["Missing timeout test"],"nonBlockingNotes":[],"questionsForUser":[]}',
      '```',
    ].join('\n');
    const res = parseOutput(ReviewVerdictSchema, fenced);
    expect(res).toEqual({
      ok: true,
      data: {
        verdict: 'reject',
        score: 2,
        acceptanceChecks: [
          { criterionIndex: 0, met: false, evidence: 'Missing timeout test in runner.test.ts' },
        ],
        blockingIssues: ['Missing timeout test'],
        nonBlockingNotes: [],
        questionsForUser: [],
      },
    });

    const proseWrapped = 'Sure! {"decision":"ignore","reason":"Stylistic nit"} Hope that helps.';
    expect(parseOutput(CriticDecisionSchema, proseWrapped)).toEqual({
      ok: true,
      data: { decision: 'ignore', reason: 'Stylistic nit' },
    });

    const proseWithBraces = 'Updated { foo } helper before verdict:\n{"decision":"amend","reason":"Edge case"}';
    expect(parseOutput(CriticDecisionSchema, proseWithBraces)).toEqual({
      ok: true,
      data: { decision: 'amend', reason: 'Edge case' },
    });

    const multipleFences = [
      'Example code:',
      '```ts',
      'function demo() { return { a: 1 }; }',
      '```',
      'Final JSON:',
      '```json',
      '{"decision":"CONTINUE","reason":"Keep going"}',
      '```',
    ].join('\n');
    expect(parseOutput(SwitchDecisionSchema, multipleFences)).toEqual({
      ok: true,
      data: { decision: 'CONTINUE', reason: 'Keep going' },
    });

    const malformed = 'not json at all';
    const bad = parseOutput(CriticDecisionSchema, malformed);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.length).toBeGreaterThan(0);
    }
  });

  it('redactSecrets masks API keys, bearer tokens, GitHub PATs, and PEM/PGP private keys, and redactUnknown masks nested structures', () => {
    const pem = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');
    const pgp = [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'lQOYBGXSecretBodyHere==',
      '-----END PGP PRIVATE KEY BLOCK-----',
    ].join('\n');
    const raw =
      `OPENAI_API_KEY=sk-proj-1234567890abcdef Authorization: Bearer eyJhbGciOiJIUzI1NiJ9 token=ghp_abcdefghijklmnop1234\n${pem}\n${pgp}`;
    const cleaned = redactSecrets(raw);
    expect(cleaned).not.toContain('sk-proj-1234567890abcdef');
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleaned).not.toContain('ghp_abcdefghijklmnop1234');
    expect(cleaned).not.toContain('b3BlbnNzaC1rZXktdjE');
    expect(cleaned).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(cleaned).not.toContain('lQOYBGXSecretBodyHere');
    expect(cleaned).not.toContain('BEGIN PGP PRIVATE KEY BLOCK');
    expect(cleaned).toContain('[REDACTED]');

    const nested = redactUnknown({
      verdict: 'pass',
      score: 5,
      reasons: [`leaked ${pgp}`, 'clean line', 'key sk-secret1234567890'],
      meta: { ok: true, count: 2 },
    });
    expect(nested.verdict).toBe('pass');
    expect(nested.score).toBe(5);
    expect(nested.meta).toEqual({ ok: true, count: 2 });
    expect(nested.reasons[0]).toBe('leaked [REDACTED]');
    expect(nested.reasons[1]).toBe('clean line');
    expect(nested.reasons[2]).toBe('key [REDACTED]');
  });
});
