import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from '@ensem/shared';
import type {
  Project,
  ProjectConfig,
  RequestLedgerEntry,
  RequestLedgerMode,
} from '@ensem/shared';
import { recordAdmissionInTx } from './events-repo.ts';
import { mainForModels, mapProject, normalizeDirPath } from './mappers.ts';
import { inImmediateTx } from './tx.ts';
import type {
  InsertProjectInput,
  PrepareResumeOptions,
  PrepareResumeResult,
  UpdateProjectPatch,
} from './types.ts';

export function getProjectRow(db: DatabaseSync, id: string, includeDefaultRenewal = true): Project | undefined {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapProject(row, includeDefaultRenewal) : undefined;
}

export function listProjectsRows(db: DatabaseSync): Project[] {
  const rows = db
    .prepare('SELECT * FROM projects ORDER BY created_at ASC, id ASC')
    .all() as Array<Record<string, unknown>>;
  return rows.map(row => mapProject(row));
}

export function findProjectByDirRow(db: DatabaseSync, dir: string): Project | undefined {
  const target = normalizeDirPath(dir);
  return listProjectsRows(db).find((p) => normalizeDirPath(p.dir) === target);
}

export function getSelectedProjectRow(db: DatabaseSync): Project | undefined {
  const selectedRow = db
    .prepare('SELECT * FROM projects WHERE selected = 1 LIMIT 1')
    .get() as Record<string, unknown> | undefined;
  if (selectedRow) return mapProject(selectedRow);

  const activeRow = db
    .prepare("SELECT * FROM projects WHERE status = 'active' LIMIT 1")
    .get() as Record<string, unknown> | undefined;
  if (activeRow) return mapProject(activeRow);

  const latestRow = db
    .prepare('SELECT * FROM projects ORDER BY created_at DESC, id DESC LIMIT 1')
    .get() as Record<string, unknown> | undefined;
  return latestRow ? mapProject(latestRow) : undefined;
}

export function activateProjectInTx(db: DatabaseSync, projectId: string): string[] {
  const prevRows = db
    .prepare("SELECT id FROM projects WHERE status = 'active' AND id != ?")
    .all(projectId) as Array<{ id: string }>;
  const pausedIds = prevRows.map((r) => String(r.id));
  db.prepare("UPDATE projects SET status = 'paused' WHERE status = 'active' AND id != ?").run(
    projectId,
  );
  db.prepare('UPDATE projects SET selected = 0 WHERE selected = 1 AND id != ?').run(projectId);
  db.prepare("UPDATE projects SET status = 'active', selected = 1 WHERE id = ?").run(projectId);
  return pausedIds;
}

export function insertProjectRow(db: DatabaseSync, input: InsertProjectInput): Project {
  const createdAt = input.createdAt ?? Date.now();
  const hasAnySelected =
    db.prepare('SELECT 1 FROM projects WHERE selected = 1 LIMIT 1').get() !== undefined;
  const shouldSelect =
    input.selected !== undefined ? input.selected : input.status === 'active' || !hasAnySelected;

  inImmediateTx(db, () => {
    if (input.status === 'active') {
      db.prepare("UPDATE projects SET status = 'paused' WHERE status = 'active'").run();
    }
    if (shouldSelect) {
      db.prepare('UPDATE projects SET selected = 0 WHERE selected = 1').run();
    }
    db.prepare(
      `INSERT INTO projects (id, name, dir, status, selected, allowed_models, main_model, config_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.name,
      input.dir,
      input.status,
      shouldSelect ? 1 : 0,
      JSON.stringify(input.allowedModels),
      mainForModels(input.allowedModels, input.mainModel, true),
      JSON.stringify(input.config),
      createdAt,
    );
  });
  return getProjectRow(db, input.id)!;
}

export function selectProjectRow(db: DatabaseSync, id: string): void {
  if (!getProjectRow(db, id)) throw new Error(`Project not found: ${id}`);
  inImmediateTx(db, () => {
    db.prepare('UPDATE projects SET selected = 0 WHERE selected = 1').run();
    db.prepare('UPDATE projects SET selected = 1 WHERE id = ?').run(id);
  });
}

export function setActiveProjectRow(db: DatabaseSync, id: string): void {
  if (!getProjectRow(db, id)) throw new Error(`Project not found: ${id}`);
  inImmediateTx(db, () => {
    activateProjectInTx(db, id);
  });
}

export function updateProjectRow(db: DatabaseSync, id: string, patch: UpdateProjectPatch): void {
  inImmediateTx(db, () => {
    const cur = getProjectRow(db, id, false);
    if (!cur) throw new Error(`Project not found: ${id}`);
    const nextStatus = patch.status ?? cur.status;
    const nextSelected = patch.selected ?? (nextStatus === 'active' || Boolean(cur.selected));
    const config =
      typeof patch.config === 'function' ? patch.config(cur.config) : (patch.config ?? cur.config);

    if (nextStatus === 'active') {
      db.prepare("UPDATE projects SET status = 'paused' WHERE status = 'active' AND id != ?").run(
        id,
      );
    }
    if (nextSelected) {
      db.prepare('UPDATE projects SET selected = 0 WHERE selected = 1 AND id != ?').run(id);
    }
    db.prepare(
      `UPDATE projects
       SET name = ?, status = ?, selected = ?, allowed_models = ?, main_model = ?, config_json = ?
       WHERE id = ?`,
    ).run(
      patch.name ?? cur.name,
      nextStatus,
      nextSelected ? 1 : 0,
      JSON.stringify(patch.allowedModels ?? cur.allowedModels),
      mainForModels(
        patch.allowedModels ?? cur.allowedModels,
        patch.mainModel ?? cur.mainModel,
        patch.mainModel !== undefined,
      ),
      JSON.stringify(config),
      id,
    );
  });
}

export function patchProjectConfigRow(
  db: DatabaseSync,
  id: string,
  updater: (cfg: ProjectConfig) => ProjectConfig,
): ProjectConfig {
  return inImmediateTx(db, () => {
    const cur = getProjectRow(db, id, false);
    if (!cur) throw new Error(`Project not found: ${id}`);
    const nextConfig = updater(cur.config);
    db.prepare('UPDATE projects SET config_json = ? WHERE id = ?').run(
      JSON.stringify(nextConfig),
      id,
    );
    return getProjectRow(db, id)!.config;
  });
}

export function prepareProjectResumeRow(
  db: DatabaseSync,
  projectId: string,
  opts?: PrepareResumeOptions,
): PrepareResumeResult {
  return inImmediateTx(db, () => {
    const cur = getProjectRow(db, projectId);
    if (!cur) {
      return { ok: false, reason: 'not_found' };
    }
    let pausedProjectIds: string[] = [];
    if (cur.status !== 'active') {
      if (opts?.activateIfPaused) {
        pausedProjectIds = activateProjectInTx(db, projectId);
      } else if (opts?.requireActive) {
        return { ok: false, reason: 'project_paused' };
      }
    }
    if (opts?.strictCritic) {
      db.prepare('UPDATE delegations SET strict_critic = 1 WHERE project_id = ? AND closed = 0').run(projectId);
      db.prepare('UPDATE requirements SET strict_critic = 1 WHERE project_id = ? AND merged = 0').run(
        projectId,
      );
    }
    recordAdmissionInTx(db, projectId, opts?.admissionEvent);
    return { ok: true, project: getProjectRow(db, projectId)!, pausedProjectIds };
  });
}

export function readRequestLedgerRow(
  db: DatabaseSync,
  requestId: string,
): RequestLedgerEntry | undefined {
  const row = db
    .prepare('SELECT * FROM request_ledger WHERE request_id = ?')
    .get(requestId) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    requestId: String(row.request_id),
    projectId: String(row.project_id),
    mode: String(row.mode) as RequestLedgerMode,
    requestText: String(row.request_text),
    strictCritic: Number(row.strict_critic ?? 0) !== 0,
    ...(row.plan_json ? { planJson: String(row.plan_json) } : {}),
    createdAt: Number(row.created_at),
  };
}

export function writeRequestLedgerInTx(db: DatabaseSync, entry: RequestLedgerEntry): void {
  db.prepare(
    `INSERT INTO request_ledger (request_id, project_id, mode, request_text, strict_critic, created_at, plan_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.requestId,
    entry.projectId,
    entry.mode,
    redactSecrets(entry.requestText),
    entry.strictCritic ? 1 : 0,
    entry.createdAt,
    entry.planJson ?? null,
  );
}
