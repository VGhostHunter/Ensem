import { z } from 'zod';
import type { ZodType } from 'zod';

export const MAX_CALL_BUDGET = 1_000_000;
export const CallBudgetSchema = z.int().min(1).max(MAX_CALL_BUDGET);

export const ScoreValueSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);

export const RequirementKindSchema = z.enum([
  'code',
  'design',
  'refactor',
  'test',
  'docs',
  'research',
  'chore',
]);
export type RequirementKind = z.infer<typeof RequirementKindSchema>;

export const DiscussionProposalSchema = z.strictObject({
  proposal: z.string(),
  risks: z.array(z.string()),
  questionsForUser: z.array(z.string()),
});
export type DiscussionProposal = z.infer<typeof DiscussionProposalSchema>;

export const MainDraftSchema = z.strictObject({
  draftPlan: z.string(),
  mergedQuestions: z.array(z.string()),
});
export type MainDraft = z.infer<typeof MainDraftSchema>;

export const DraftReviewSchema = z.strictObject({
  verdict: z.enum(['approve', 'object']),
  objections: z.array(z.string()),
  questionsForUser: z.array(z.string()),
});
export type DraftReview = z.infer<typeof DraftReviewSchema>;

export const DiscussionTurnSchema = z.strictObject({
  proposal: z.string(),
  critiques: z.array(z.string()),
  vote: z.enum(['agree', 'disagree']),
  questionsForUser: z.array(z.string()),
});
export type DiscussionTurn = z.infer<typeof DiscussionTurnSchema>;

export const MainSynthesisSchema = z.strictObject({
  plan: z.string(),
  dissent: z.array(z.string()),
  questionsForUser: z.array(z.string()),
});
export type MainSynthesis = z.infer<typeof MainSynthesisSchema>;

export const IncubationDesignSchema = z.strictObject({
  designSpec: z.string().min(1),
  summary: z.string(),
  questionsForUser: z.array(z.string()),
});
export type IncubationDesign = z.infer<typeof IncubationDesignSchema>;

export const IncubationPlanSchema = z.strictObject({
  implementationPlan: z.string().min(1),
  summary: z.string(),
  questionsForUser: z.array(z.string()),
});
export type IncubationPlan = z.infer<typeof IncubationPlanSchema>;

export const RequirementItemSchema = z.strictObject({
  title: z.string().min(1),
  detail: z.string(),
  kind: RequirementKindSchema,
  acceptance: z.array(z.string().min(1)).min(1),
  highRisk: z.boolean(),
  targetFiles: z.array(z.string()),
  relatedTests: z.array(z.string()),
  constraints: z.array(z.string()),
});
export type RequirementItem = z.infer<typeof RequirementItemSchema>;

const orderedIds = z.array(z.string().min(1)).min(1).refine(ids => new Set(ids).size === ids.length);
const assignedItem = RequirementItemSchema.extend({
  modelPlan: z.strictObject({ writers: orderedIds, reviewers: orderedIds }),
});

export const RequirementSplitSchema = z.strictObject({
  requirements: z.array(z.union([assignedItem, RequirementItemSchema])),
});
export type RequirementSplit = z.infer<typeof RequirementSplitSchema>;

export const WriterReportSchema = z.strictObject({
  summary: z.string(),
  filesTouched: z.array(z.string()),
  questionsForUser: z.array(z.string()),
});
export type WriterReport = z.infer<typeof WriterReportSchema>;

export const AcceptanceCheckSchema = z.strictObject({
  criterionIndex: z.number().int(),
  met: z.boolean(),
  evidence: z.string(),
});
export type AcceptanceCheck = z.infer<typeof AcceptanceCheckSchema>;

export const ReviewVerdictSchema = z.strictObject({
  verdict: z.enum(['pass', 'reject', 'uncertain']),
  score: ScoreValueSchema,
  acceptanceChecks: z.array(AcceptanceCheckSchema),
  blockingIssues: z.array(z.string()),
  nonBlockingNotes: z.array(z.string()),
  questionsForUser: z.array(z.string()),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export type ReviewContractValidation =
  | { ok: true; normalizedChecks: AcceptanceCheck[] }
  | { ok: false; error: string };

export function validateReviewVerdictContract(
  verdict: ReviewVerdict,
  expectedAcceptanceCount: number,
): ReviewContractValidation {
  const count = expectedAcceptanceCount;
  const rawChecks = verdict.acceptanceChecks;

  for (let i = 0; i < rawChecks.length; i += 1) {
    if (!rawChecks[i]!.evidence.trim()) {
      return {
        ok: false,
        error: `Contract violation: acceptanceChecks[${i}].evidence must be non-empty`,
      };
    }
  }

  let normalizedChecks: AcceptanceCheck[] = [];
  if (rawChecks.length > 0) {
    if (verdict.verdict !== 'pass' && rawChecks.length !== count) {
      return {
        ok: false,
        error: 'Contract violation: list every zero-based acceptance criterion or omit checks and provide blocking issues or questions',
      };
    }
    const rawIndices = rawChecks.map((c) => c.criterionIndex);
    const uniqueRaw = new Set(rawIndices);
    if (uniqueRaw.size !== rawChecks.length) {
      return {
        ok: false,
        error: 'Contract violation: acceptanceChecks contains duplicate criterionIndex values',
      };
    }
    if (rawIndices.some((idx) => !Number.isInteger(idx) || idx < 0 || idx >= count)) {
      return {
        ok: false,
        error: count === 0
          ? 'Contract violation: acceptanceChecks must be empty when there are no criteria'
          : `Contract violation: criterionIndex must be zero-based and within 0..${count - 1}`,
      };
    }
    normalizedChecks = rawChecks
      .map((c) => ({
        criterionIndex: c.criterionIndex,
        met: c.met,
        evidence: c.evidence.trim(),
      }))
      .sort((a, b) => a.criterionIndex - b.criterionIndex);
  }

  const stringListChecks: Array<[string, readonly string[]]> = [
    ['blockingIssues', verdict.blockingIssues],
    ['nonBlockingNotes', verdict.nonBlockingNotes],
    ['questionsForUser', verdict.questionsForUser],
  ];
  for (const [field, items] of stringListChecks) {
    for (let i = 0; i < items.length; i += 1) {
      if (!items[i]!.trim()) {
        return {
          ok: false,
          error: `Contract violation: ${field}[${i}] must be non-empty`,
        };
      }
    }
  }

  if (verdict.verdict === 'pass') {
    if (normalizedChecks.length !== count) {
      return {
        ok: false,
        error: `Contract violation: pass verdict must verify all ${count} acceptance criteria (got ${normalizedChecks.length})`,
      };
    }
    if (normalizedChecks.some((c) => !c.met)) {
      return {
        ok: false,
        error: 'Contract violation: pass verdict requires met=true for every acceptance criterion',
      };
    }
    if (verdict.blockingIssues.length > 0) {
      return {
        ok: false,
        error: 'Contract violation: pass verdict must have empty blockingIssues',
      };
    }
    if (verdict.questionsForUser.length > 0) {
      return {
        ok: false,
        error: 'Contract violation: pass verdict must have empty questionsForUser',
      };
    }
    return { ok: true, normalizedChecks };
  }

  if (verdict.verdict === 'reject') {
    const hasUnmet = normalizedChecks.some((c) => !c.met);
    if (verdict.blockingIssues.length === 0 && !hasUnmet) {
      return {
        ok: false,
        error: 'Contract violation: reject verdict requires at least one blockingIssue or unmet acceptanceCheck',
      };
    }
    if (verdict.questionsForUser.length > 0) {
      return {
        ok: false,
        error: 'Contract violation: reject verdict cannot include questionsForUser (use uncertain instead)',
      };
    }
    return { ok: true, normalizedChecks };
  }

  // verdict === 'uncertain'
  if (verdict.questionsForUser.length === 0) {
    return {
      ok: false,
      error: 'Contract violation: uncertain verdict requires at least one non-empty questionsForUser entry',
    };
  }
  return { ok: true, normalizedChecks };
}

export function createReviewVerdictSchema(expectedAcceptanceCount: number): ZodType<ReviewVerdict> {
  return ReviewVerdictSchema.superRefine((val, ctx) => {
    const check = validateReviewVerdictContract(val, expectedAcceptanceCount);
    if (!check.ok) {
      ctx.addIssue({
        code: 'custom',
        message: check.error,
      });
    }
  });
}

export const ObjectionSchema = z.strictObject({
  severity: z.enum(['low', 'high']),
  text: z.string().min(1),
});
export type Objection = z.infer<typeof ObjectionSchema>;

export const CriticReportSchema = z.strictObject({
  objections: z.array(ObjectionSchema),
  nonBlockingNotes: z.array(z.string().refine(note => note.trim().length > 0, 'Expected a non-empty note')),
});
export type CriticReport = z.infer<typeof CriticReportSchema>;

export const SwitchDecisionSchema = z.strictObject({
  decision: z.enum(['CONTINUE', 'REDO']),
  reason: z.string(),
});
export type SwitchDecision = z.infer<typeof SwitchDecisionSchema>;

export const CriticDecisionSchema = z.strictObject({
  decision: z.enum(['ignore', 'amend', 'interrupt']),
  reason: z.string(),
});
export type CriticDecision = z.infer<typeof CriticDecisionSchema>;

export const MainDecisionSchema = z.strictObject({
  decision: z.enum(['CONTINUE', 'REDO', 'ignore', 'amend', 'interrupt']),
  reason: z.string(),
});
export type MainDecision = z.infer<typeof MainDecisionSchema>;

export const QualityScoresSchema = z.strictObject({
  scores: z.array(
    z.strictObject({
      modelId: z.string().min(1),
      score: ScoreValueSchema,
      reason: z.string(),
    }),
  ),
});
export type QualityScores = z.infer<typeof QualityScoresSchema>;

function normalizeSchemaNode(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(normalizeSchemaNode);

  const rec = node as Record<string, unknown>;
  // 将字面量整数联合压成 { type: "integer", enum: [...] }，兼容各家严格模式。
  if (Array.isArray(rec.anyOf) && rec.anyOf.length > 0) {
    const items = rec.anyOf as Array<Record<string, unknown>>;
    if (items.every((it) => typeof it.const === 'number' && Number.isInteger(it.const))) {
      return { type: 'integer', enum: items.map((it) => it.const) };
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === '$schema') continue;
    out[k] = normalizeSchemaNode(v);
  }
  if (out.type === 'integer' && out.enum === undefined) {
    delete out.minimum;
    delete out.maximum;
  }
  if (out.type === 'object' && out.additionalProperties === undefined) {
    out.additionalProperties = false;
  }
  return out;
}

export function toStrictJsonSchema(schema: ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema);
  return normalizeSchemaNode(raw) as Record<string, unknown>;
}

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function extractJsonCandidates(raw: string): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SyntaxError('Empty output');
  }
  try {
    return [JSON.parse(trimmed)];
  } catch {
    const candidates: unknown[] = [];

    // 从后往前检查所有 ```...``` 代码块，避免前面的示例代码块干扰最终 JSON。
    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    const fences: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(trimmed)) !== null) {
      if (match[1]) fences.push(match[1].trim());
    }
    for (let i = fences.length - 1; i >= 0; i--) {
      try {
        candidates.push(JSON.parse(fences[i]!));
      } catch {}
    }

    // 扫描正文中所有平衡的顶层 {...} JSON 对象（从后往前优先取末尾结论）。
    const objects = extractBalancedJsonObjects(trimmed);
    for (let i = objects.length - 1; i >= 0; i--) {
      try {
        candidates.push(JSON.parse(objects[i]!));
      } catch {}
    }

    if (candidates.length > 0) {
      return candidates;
    }
    throw new SyntaxError('No valid JSON object found in output');
  }
}

export type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string };

export function parseOutput<T>(schema: ZodType<T>, raw: unknown): ParseResult<T> {
  let candidates: unknown[] = [raw];
  if (typeof raw === 'string') {
    try {
      candidates = extractJsonCandidates(raw);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  let lastError = 'Invalid output';
  for (const candidate of candidates) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) {
      return { ok: true, data: parsed.data };
    }
    lastError = parsed.error.issues
      .map((iss) => `${iss.path.join('.') || '<root>'}: ${iss.message}`)
      .join('; ');
  }
  return { ok: false, error: lastError };
}
