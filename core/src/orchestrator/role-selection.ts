import type { ModelId, ModelProfile, Project, RoleModelPolicy } from '@ensem/shared';
import type { Availability } from '../models/availability.ts';
import { resolveMainProfile } from '../models/select.ts';

export function primaryRolePool(pool: readonly ModelProfile[], policy: RoleModelPolicy): ModelProfile[] {
  return pool.filter(profile => policy.primary.length
    ? policy.primary.includes(profile.id)
    : !policy.backups.includes(profile.id));
}

export function orderedProfiles(pool: readonly ModelProfile[], ids: readonly ModelId[]): ModelProfile[] {
  return ids.flatMap(id => pool.find(profile => profile.id === id) ?? []);
}

export function chooseRoleModel(
  pool: ModelProfile[],
  policy: RoleModelPolicy | undefined,
  choose: (eligible: ModelProfile[]) => ModelProfile | null | undefined,
  chooseBackup = choose,
): ModelProfile | null {
  if (!policy) return choose(pool) ?? null;
  const preferred = choose(primaryRolePool(pool, policy));
  if (preferred) return preferred;
  for (const profile of orderedProfiles(pool, policy.backups)) {
    const backup = chooseBackup([profile]);
    if (backup) return backup;
  }
  return null;
}

export function projectMainOrder(project: Project, allowed: readonly ModelProfile[]): ModelProfile[] {
  const explicit = project.config.roleModels?.main;
  return explicit
    ? orderedProfiles(allowed, [project.mainModel, ...explicit.backups])
    : [...orderedProfiles(allowed, [project.mainModel]), ...allowed.filter(p => p.id !== project.mainModel)];
}

export function selectProjectMain(
  project: Project, allowed: ModelProfile[], availability: Availability, exclude?: ReadonlySet<ModelId>,
) {
  if (project.config.roleModels?.main) {
    return projectMainOrder(project, allowed).find(profile => !exclude?.has(profile.id) && availability.isUp(profile.id));
  }
  return resolveMainProfile(allowed, project.mainModel, availability, exclude);
}
