import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { ModelProfileSchema } from '@ensem/shared';
export { ModelProfileSchema };
import type { ModelProfile } from '@ensem/shared';
import { defaultDataDir } from '../app-data.ts';

export const ModelProfileListSchema = z
  .array(ModelProfileSchema)
  .min(1)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < list.length; i += 1) {
      const id = list[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'id'],
          message: `Duplicate model profile id "${id}"`,
        });
      }
      seen.add(id);
    }
  });

const BUILTIN_PROFILES: readonly ModelProfile[] = [
  {
    id: 'claude-opus',
    channel: 'claude',
    model: 'claude-opus-4-6',
    strengths: ['design', 'aesthetics', 'review', 'architecture'],
    costTier: 3,
    speedTier: 2,
  },
  {
    id: 'gpt-codex',
    channel: 'codex',
    model: 'gpt-5.3-codex',
    strengths: ['code', 'refactor', 'test'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'gemini-pro',
    channel: 'agy',
    model: 'gemini-2.5-pro',
    strengths: ['long-context', 'research', 'audio', 'review'],
    costTier: 1,
    speedTier: 2,
  },
  {
    id: 'deepseek-flash',
    channel: 'dsh',
    model: 'default',
    strengths: ['chore', 'docs', 'fast'],
    costTier: 1,
    speedTier: 3,
  },
];

export function defaultModelsConfigPath(): string {
  return join(defaultDataDir(), 'models.json');
}

function cloneValidatedProfiles(parsed: readonly z.infer<typeof ModelProfileSchema>[]): ModelProfile[] {
  return parsed.map((p) => ({
    id: p.id,
    channel: p.channel,
    model: p.model,
    ...(p.provider !== undefined ? { provider: p.provider } : {}),
    ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
    strengths: [...p.strengths],
    costTier: p.costTier,
    speedTier: p.speedTier,
  }));
}

// Split provider-qualified dsh model routes ("provider/model") into separate provider + model fields.
function normalizeProfileRoute(profile: ModelProfile): ModelProfile {
  if (profile.channel !== 'dsh' || profile.provider !== undefined) return profile;
  const slash = profile.model.indexOf('/');
  if (slash <= 0 || slash === profile.model.length - 1) return profile;
  return { ...profile, provider: profile.model.slice(0, slash), model: profile.model.slice(slash + 1) };
}

export function validateProfiles(raw: unknown): ModelProfile[] {
  const checked = ModelProfileListSchema.safeParse(raw);
  if (!checked.success) {
    const detail = checked.error.issues
      .map((iss) => `${iss.path.join('.') || '<root>'}: ${iss.message}`)
      .join('; ');
    throw new Error(detail);
  }
  return cloneValidatedProfiles(checked.data);
}

export function defaultProfiles(configPath?: string): ModelProfile[] {
  const target = configPath ?? defaultModelsConfigPath();
  if (existsSync(target)) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(readFileSync(target, 'utf8'));
    } catch (err) {
      throw new Error(
        `Invalid models.json (${target}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      return validateProfiles(rawJson).map(normalizeProfileRoute);
    } catch (err) {
      throw new Error(
        `Invalid models.json (${target}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return BUILTIN_PROFILES.map((p) => normalizeProfileRoute({ ...p, strengths: [...p.strengths] }));
}

export function saveProfiles(profiles: readonly ModelProfile[], configPath?: string): ModelProfile[] {
  const target = configPath ?? defaultModelsConfigPath();
  const validated = validateProfiles(profiles);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.models.json.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, target);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return validated;
}
