import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CURRENT_SCHEMA_VERSION = 6;

export class SchemaVersionError extends Error {
  readonly databaseVersion: number;
  readonly supportedVersion: number;

  constructor(databaseVersion: number, supportedVersion: number) {
    super(
      `Database schema_version (${databaseVersion}) is newer than supported version (${supportedVersion}). Upgrade Ensem before opening this database.`,
    );
    this.name = 'SchemaVersionError';
    this.databaseVersion = databaseVersion;
    this.supportedVersion = supportedVersion;
  }
}

const SCHEMA_SQL = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return row !== undefined;
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

function hasNarrowCallsVerdictCheck(db: DatabaseSync): boolean {
  if (!hasTable(db, 'calls')) return false;
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'calls'")
    .get() as { sql?: string } | undefined;
  return typeof row?.sql === 'string' && /CHECK\s*\(\s*verdict\s+IN\s*\(/i.test(row.sql);
}

function relaxCallsVerdictCheckInTx(db: DatabaseSync): void {
  if (!hasNarrowCallsVerdictCheck(db)) return;
  db.exec(`
    DROP TRIGGER IF EXISTS trg_calls_require_scope_ins;
    DROP TRIGGER IF EXISTS trg_calls_require_scope_upd;
    CREATE TABLE calls_relaxed (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE,
      requirement_id TEXT REFERENCES requirements(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('writer', 'reviewer', 'critic', 'main', 'discussant')),
      round INTEGER NOT NULL,
      verdict TEXT,
      attempts_json TEXT NOT NULL DEFAULT '[]',
      duration_ms INTEGER NOT NULL,
      invocations INTEGER NOT NULL DEFAULT 1,
      cost_usd REAL,
      session_id TEXT,
      created_at INTEGER NOT NULL,
      CHECK (project_id IS NOT NULL OR thread_id IS NOT NULL)
    );
    INSERT INTO calls_relaxed (
      id, project_id, thread_id, requirement_id, model_id, role, round,
      verdict, attempts_json, duration_ms, invocations, cost_usd, session_id, created_at
    )
    SELECT
      id, project_id, thread_id, requirement_id, model_id, role, round,
      verdict, COALESCE(attempts_json, '[]'), duration_ms, COALESCE(invocations, 1), cost_usd, session_id, created_at
    FROM calls;
    DROP TABLE calls;
    ALTER TABLE calls_relaxed RENAME TO calls;
    CREATE INDEX IF NOT EXISTS idx_calls_requirement ON calls(requirement_id);
    CREATE INDEX IF NOT EXISTS idx_calls_project ON calls(project_id);
    CREATE INDEX IF NOT EXISTS idx_calls_thread ON calls(thread_id) WHERE thread_id IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS trg_calls_require_scope_ins
    BEFORE INSERT ON calls
    WHEN NEW.project_id IS NULL AND NEW.thread_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'calls requires project_id or thread_id');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_calls_require_scope_upd
    BEFORE UPDATE OF project_id, thread_id ON calls
    WHEN NEW.project_id IS NULL AND NEW.thread_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'calls requires project_id or thread_id');
    END;
  `);
}

function readVersion(db: DatabaseSync): number {
  if (!hasTable(db, 'schema_meta')) return 0;
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  return row ? Number(row.value) : 0;
}

function writeVersion(db: DatabaseSync, version: number): void {
  db.prepare(
    "INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(version));
}

function migrateToV3(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      participants_json TEXT NOT NULL,
      main_model TEXT NOT NULL,
      call_budget INTEGER NOT NULL DEFAULT 40,
      strict_no_tools_only INTEGER NOT NULL DEFAULT 1,
      sessions_json TEXT NOT NULL DEFAULT '{}',
      last_seen_seq_json TEXT NOT NULL DEFAULT '{}',
      summary_text TEXT,
      summary_up_to_seq INTEGER,
      confirmed_decisions_json TEXT NOT NULL DEFAULT '[]',
      exported_up_to_seq INTEGER NOT NULL DEFAULT 0,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      status TEXT NOT NULL CHECK (status IN ('chatting', 'incubating', 'converted', 'archived')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_threads_updated ON chat_threads(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_threads_project
      ON chat_threads(project_id)
      WHERE project_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS incubations (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      request_id TEXT,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      target_dir TEXT NOT NULL,
      slug TEXT NOT NULL,
      stage TEXT NOT NULL CHECK (
        stage IN (
          'designing',
          'awaiting_design_approval',
          'planning',
          'committing',
          'splitting',
          'completed',
          'failed'
        )
      ),
      strict_critic INTEGER NOT NULL DEFAULT 0,
      allow_init INTEGER NOT NULL DEFAULT 0,
      design_version INTEGER NOT NULL DEFAULT 1,
      approved_design_version INTEGER,
      pending_inbox_id TEXT,
      design_path TEXT,
      plan_path TEXT,
      design_spec TEXT,
      implementation_plan TEXT,
      dissent_json TEXT NOT NULL DEFAULT '[]',
      commit_sha TEXT,
      owner_id TEXT,
      claimed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_incubations_active_target_dir
      ON incubations(target_dir)
      WHERE stage NOT IN ('completed', 'failed');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_incubations_active_thread
      ON incubations(thread_id)
      WHERE stage NOT IN ('completed', 'failed');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_incubations_thread_request
      ON incubations(thread_id, request_id)
      WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_incubations_thread ON incubations(thread_id, created_at);
  `);

  addColumnIfMissing(
    db,
    'messages',
    'thread_id',
    'thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE',
  );
  addColumnIfMissing(db, 'messages', 'seq', 'seq INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    WITH numbered AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY scope_key ORDER BY created_at ASC, rowid ASC) AS rn
      FROM messages
    )
    UPDATE messages SET seq = (SELECT rn FROM numbered WHERE numbered.id = messages.id)
    WHERE seq = 0;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_scope_seq ON messages(scope_key, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id) WHERE thread_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS chat_turns (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      user_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      queue_json TEXT NOT NULL,
      next_index INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('running', 'stopped', 'completed')),
      owner_id TEXT,
      claimed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (thread_id, request_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_turns_single_running
      ON chat_turns(thread_id)
      WHERE status = 'running';
    CREATE INDEX IF NOT EXISTS idx_chat_turns_thread ON chat_turns(thread_id, created_at);
  `);

  addColumnIfMissing(
    db,
    'calls',
    'thread_id',
    'thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE',
  );
  addColumnIfMissing(
    db,
    'call_reservations',
    'thread_id',
    'thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE',
  );
  addColumnIfMissing(
    db,
    'inbox_items',
    'thread_id',
    'thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE',
  );
  addColumnIfMissing(
    db,
    'inbox_items',
    'incubation_id',
    'incubation_id TEXT REFERENCES incubations(id) ON DELETE CASCADE',
  );
  addColumnIfMissing(db, 'inbox_items', 'design_version', 'design_version INTEGER');
  addColumnIfMissing(db, 'workspace_processes', 'registered_at', 'registered_at INTEGER');
  addColumnIfMissing(db, 'requirements', 'handoff_json', 'handoff_json TEXT');
  addColumnIfMissing(db, 'incubations', 'options_json', 'options_json TEXT');

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_calls_thread ON calls(thread_id) WHERE thread_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_call_reservations_thread
      ON call_reservations(thread_id)
      WHERE thread_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_inbox_thread_status
      ON inbox_items(thread_id, status)
      WHERE thread_id IS NOT NULL;

    CREATE TRIGGER IF NOT EXISTS trg_calls_require_scope_ins
    BEFORE INSERT ON calls
    WHEN NEW.project_id IS NULL AND NEW.thread_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'calls requires project_id or thread_id');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_calls_require_scope_upd
    BEFORE UPDATE OF project_id, thread_id ON calls
    WHEN NEW.project_id IS NULL AND NEW.thread_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'calls requires project_id or thread_id');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_call_reservations_require_scope_ins
    BEFORE INSERT ON call_reservations
    WHEN NEW.project_id IS NULL AND NEW.thread_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'call_reservations requires project_id or thread_id');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_call_reservations_require_scope_upd
    BEFORE UPDATE OF project_id, thread_id ON call_reservations
    WHEN NEW.project_id IS NULL AND NEW.thread_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'call_reservations requires project_id or thread_id');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_inbox_items_require_scope_ins
    BEFORE INSERT ON inbox_items
    WHEN NEW.project_id IS NULL AND NEW.thread_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'inbox_items requires project_id or thread_id');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_inbox_items_require_scope_upd
    BEFORE UPDATE OF project_id, thread_id ON inbox_items
    WHEN NEW.project_id IS NULL AND NEW.thread_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'inbox_items requires project_id or thread_id');
    END;
  `);
  relaxCallsVerdictCheckInTx(db);
}

function rebuildV6Table(
  db: DatabaseSync, table: 'requirements' | 'delegations' | 'events' | 'inbox_items',
  columns: string, select = 'SELECT ' + columns + ' FROM ' + table + ' ORDER BY rowid',
): void {
  const start = 'CREATE TABLE IF NOT EXISTS ' + table + ' (';
  const offset = SCHEMA_SQL.indexOf(start);
  const end = SCHEMA_SQL.indexOf('\n);', offset);
  if (offset === -1 || end === -1) throw new Error('Missing schema definition for ' + table);
  const next = table + '_v6';
  const definition = SCHEMA_SQL.slice(offset + start.length, end);
  db.exec(`
    CREATE TABLE ${next} (${definition}\n);
    INSERT INTO ${next} (${columns}) ${select};
    DROP TABLE ${table};
    ALTER TABLE ${next} RENAME TO ${table};
  `);
}

function migrateToV6(db: DatabaseSync): void {
  addColumnIfMissing(db, 'requirements', 'handoff_json', 'handoff_json TEXT');
  rebuildV6Table(db, 'requirements', `
    id, project_id, title, detail, kind, acceptance_json, handoff_json, model_plan_json,
    high_risk, strict_critic, approved_commit, approved_base, writer_model, writer_session,
    critic_approved_commit, delegation_id, split_index, claimed_by, claimed_at,
    status, phase, phase_payload_json, ord, merged, created_at
  `);
  // A v5 database could have already deleted the runtime record for an inbox
  // item's delegation. Recover its identity so a late answer stays scoped.
  if (!hasColumn(db, 'delegations', 'closed')) {
    rebuildV6Table(db, 'delegations', `
      id, project_id, topic, strict_critic, plan, effective_main_id,
      qa_history_json, owner_id, claimed_at, created_at
    `);
    db.exec(`
      INSERT INTO delegations (id, project_id, topic, created_at, closed)
      SELECT item.delegation_id, project.id, '', MIN(item.created_at), 1
      FROM inbox_items AS item
      LEFT JOIN chat_threads AS thread ON thread.id = item.thread_id
      JOIN projects AS project ON project.id = COALESCE(item.project_id, thread.project_id)
      LEFT JOIN delegations AS known ON known.id = item.delegation_id
      WHERE item.delegation_id IS NOT NULL AND known.id IS NULL
      GROUP BY item.delegation_id
      HAVING COUNT(DISTINCT project.id) = 1
    `);
  }

  rebuildV6Table(db, 'events', 'id, project_id, requirement_id, type, payload_json, created_at', `
    SELECT event.id, project.id, req.id, event.type, event.payload_json, event.created_at
    FROM events AS event
    LEFT JOIN projects AS project ON project.id = event.project_id
    LEFT JOIN requirements AS req ON req.id = event.requirement_id
    ORDER BY event.rowid
  `);
  rebuildV6Table(db, 'inbox_items', `
    id, project_id, thread_id, incubation_id, design_version, requirement_id, delegation_id,
    kind, reason, from_model, text, context, status, answer_json, answer_kind, answer_delta,
    answer_budget, created_at, answered_at, consumed_at
  `, `
    SELECT item.id, item.project_id, item.thread_id, item.incubation_id, item.design_version, req.id, deleg.id,
      item.kind, item.reason, item.from_model, item.text, item.context, item.status, item.answer_json,
      item.answer_kind, item.answer_delta, item.answer_budget, item.created_at, item.answered_at, item.consumed_at
    FROM inbox_items AS item
    LEFT JOIN requirements AS req ON req.id = item.requirement_id
    LEFT JOIN delegations AS deleg ON deleg.id = item.delegation_id
    ORDER BY item.rowid
  `);
  db.exec(SCHEMA_SQL);
}

function migrate(db: DatabaseSync, fromVersion: number): void {
  if (fromVersion === 0) {
    db.exec(SCHEMA_SQL);
    writeVersion(db, CURRENT_SCHEMA_VERSION);
    return;
  }
  if (fromVersion < 2) {
    addColumnIfMissing(db, 'calls', 'attempts_json', "attempts_json TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, 'call_reservations', 'attempt_json', 'attempt_json TEXT');
    addColumnIfMissing(db, 'requirements', 'model_plan_json', 'model_plan_json TEXT');
    addColumnIfMissing(db, 'request_ledger', 'plan_json', 'plan_json TEXT');
  }
  if (fromVersion < 3) {
    migrateToV3(db);
  }
  if (fromVersion < 4) {
    addColumnIfMissing(db, 'call_reservations', 'launching_at', 'launching_at INTEGER');
  }
  if (fromVersion < 5) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS incubation_admissions (
        thread_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
        target_dir TEXT NOT NULL UNIQUE,
        incubation_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        claimed_at INTEGER NOT NULL
      );
    `);
  }
  if (fromVersion < 6) migrateToV6(db);
  writeVersion(db, CURRENT_SCHEMA_VERSION);
}

export function openDatabase(path: string, busyTimeoutMs = 5_000): DatabaseSync {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path, { timeout: busyTimeoutMs });
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (path !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL');
    }
    const version = readVersion(db);
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new SchemaVersionError(version, CURRENT_SCHEMA_VERSION);
    }
    if (
      version < CURRENT_SCHEMA_VERSION ||
      (hasTable(db, 'workspace_processes') &&
        !hasColumn(db, 'workspace_processes', 'registered_at')) ||
      (hasTable(db, 'requirements') && !hasColumn(db, 'requirements', 'handoff_json')) ||
      (hasTable(db, 'incubations') && !hasColumn(db, 'incubations', 'options_json')) ||
      hasNarrowCallsVerdictCheck(db)
    ) {
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN IMMEDIATE');
      try {
        const lockedVersion = readVersion(db);
        if (lockedVersion > CURRENT_SCHEMA_VERSION) {
          throw new SchemaVersionError(lockedVersion, CURRENT_SCHEMA_VERSION);
        }
        if (lockedVersion < CURRENT_SCHEMA_VERSION) migrate(db, lockedVersion);
        // Same-version backfills also apply on the first open of an older database.
        if (hasTable(db, 'workspace_processes')) {
          addColumnIfMissing(db, 'workspace_processes', 'registered_at', 'registered_at INTEGER');
        }
        if (hasTable(db, 'requirements')) {
          addColumnIfMissing(db, 'requirements', 'handoff_json', 'handoff_json TEXT');
        }
        if (hasTable(db, 'incubations')) {
          addColumnIfMissing(db, 'incubations', 'options_json', 'options_json TEXT');
        }
        relaxCallsVerdictCheckInTx(db);
        db.exec('COMMIT');
        db.exec('PRAGMA foreign_keys = ON');
      } catch (err) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw err;
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function getSchemaVersion(db: DatabaseSync): number {
  return readVersion(db);
}
