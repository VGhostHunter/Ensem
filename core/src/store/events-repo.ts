import type { DatabaseSync } from 'node:sqlite';
import { redactUnknown } from '@ensem/shared';
import type { WorkbenchEvent } from '@ensem/shared';
import { mapEvent } from './mappers.ts';
import type { InsertEventInput, ProjectAdmissionEvent } from './types.ts';

export function writeEventRow(db: DatabaseSync, input: InsertEventInput): void {
  db.prepare(
    `INSERT INTO events (id, project_id, requirement_id, type, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id, input.projectId, input.requirementId ?? null, input.type,
    JSON.stringify(redactUnknown(input.payload ?? null)), input.createdAt ?? Date.now(),
  );
}

export function recordAdmissionInTx(db: DatabaseSync, projectId: string, event: ProjectAdmissionEvent | undefined): void {
  if (event) writeEventRow(db, { ...event, projectId });
}

export function getEventRow(db: DatabaseSync, id: string): WorkbenchEvent | undefined {
  const row = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  return row ? mapEvent(row) : undefined;
}

export function listEventsRows(db: DatabaseSync, projectId?: string, requirementId?: string): WorkbenchEvent[] {
  const clauses = [
    ...(projectId === undefined ? [] : ['project_id = ?']),
    ...(requirementId === undefined ? [] : ['requirement_id = ?']),
  ];
  const params = [projectId, requirementId].filter((id): id is string => id !== undefined);
  const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = db.prepare('SELECT * FROM events' + where + ' ORDER BY created_at ASC, rowid ASC').all(...params);
  return rows.map(mapEvent);
}
