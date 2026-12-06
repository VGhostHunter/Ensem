CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  dir TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused')),
  selected INTEGER NOT NULL DEFAULT 0,
  allowed_models TEXT NOT NULL,
  main_model TEXT NOT NULL,
  config_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_single_active ON projects(status) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_single_selected ON projects(selected) WHERE selected = 1;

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
  options_json TEXT,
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

-- 临时占用，先于目录检查和初始化建档，授权或失败后可释放并重试。
CREATE TABLE IF NOT EXISTS incubation_admissions (
  thread_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  target_dir TEXT NOT NULL UNIQUE,
  incubation_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'code',
  acceptance_json TEXT NOT NULL DEFAULT '[]',
  handoff_json TEXT,
  model_plan_json TEXT,
  high_risk INTEGER NOT NULL DEFAULT 0,
  strict_critic INTEGER NOT NULL DEFAULT 0,
  approved_commit TEXT,
  approved_base TEXT,
  writer_model TEXT,
  writer_session TEXT,
  critic_approved_commit TEXT,
  delegation_id TEXT,
  split_index INTEGER,
  claimed_by TEXT,
  claimed_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'blocked', 'done')),
  phase TEXT NOT NULL DEFAULT 'writing',
  phase_payload_json TEXT NOT NULL DEFAULT '{}',
  ord INTEGER NOT NULL,
  merged INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_requirements_project_ord ON requirements(project_id, ord);
CREATE INDEX IF NOT EXISTS idx_requirements_delegation
  ON requirements(delegation_id)
  WHERE delegation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_requirements_delegation_split
  ON requirements(project_id, delegation_id, split_index)
  WHERE delegation_id IS NOT NULL AND split_index IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_processes (
  requirement_id TEXT PRIMARY KEY REFERENCES requirements(id) ON DELETE CASCADE,
  pgid INTEGER NOT NULL,
  registered_at INTEGER
);

CREATE TABLE IF NOT EXISTS calls (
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

CREATE INDEX IF NOT EXISTS idx_calls_requirement ON calls(requirement_id);
CREATE INDEX IF NOT EXISTS idx_calls_project ON calls(project_id);
CREATE INDEX IF NOT EXISTS idx_calls_thread ON calls(thread_id) WHERE thread_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS call_reservations (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE,
  requirement_id TEXT,
  model_id TEXT NOT NULL DEFAULT 'unknown',
  role TEXT NOT NULL DEFAULT 'main',
  round INTEGER NOT NULL DEFAULT 1,
  owner_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'dispatched' CHECK (state IN ('reserved', 'dispatched')),
  launching_at INTEGER,
  attempt_json TEXT,
  created_at INTEGER NOT NULL,
  CHECK (project_id IS NOT NULL OR thread_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_call_reservations_project ON call_reservations(project_id);
CREATE INDEX IF NOT EXISTS idx_call_reservations_thread
  ON call_reservations(thread_id)
  WHERE thread_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  sender TEXT NOT NULL,
  role_tag TEXT CHECK (role_tag IN ('main', 'critic')),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_scope_seq ON messages(scope_key, seq);
CREATE INDEX IF NOT EXISTS idx_messages_scope ON messages(scope_key, created_at);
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

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  requirement_id TEXT REFERENCES requirements(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_project ON events(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_requirement ON events(requirement_id);

CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE,
  incubation_id TEXT REFERENCES incubations(id) ON DELETE CASCADE,
  design_version INTEGER,
  requirement_id TEXT REFERENCES requirements(id) ON DELETE SET NULL,
  delegation_id TEXT REFERENCES delegations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('question', 'approval', 'escalation')),
  reason TEXT NOT NULL DEFAULT 'other',
  from_model TEXT NOT NULL,
  text TEXT NOT NULL,
  context TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'answered')),
  answer_json TEXT,
  answer_kind TEXT,
  answer_delta INTEGER,
  answer_budget INTEGER,
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  consumed_at INTEGER,
  CHECK (project_id IS NOT NULL OR thread_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_inbox_project_status ON inbox_items(project_id, status);
CREATE INDEX IF NOT EXISTS idx_inbox_thread_status
  ON inbox_items(thread_id, status)
  WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_requirement_status ON inbox_items(requirement_id, status);
CREATE INDEX IF NOT EXISTS idx_inbox_delegation ON inbox_items(delegation_id);
CREATE INDEX IF NOT EXISTS idx_inbox_pending_scope ON inbox_items(thread_id, project_id) WHERE status = 'pending';

-- 每个项目至多一条活跃委托。关闭后保留身份，迟到的答复仍归原委托。
CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  strict_critic INTEGER NOT NULL DEFAULT 0,
  plan TEXT,
  effective_main_id TEXT,
  qa_history_json TEXT NOT NULL DEFAULT '[]',
  owner_id TEXT,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_delegations_active_project ON delegations(project_id) WHERE closed = 0;

CREATE TABLE IF NOT EXISTS discussion_steps (
  delegation_id TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  step_json TEXT NOT NULL,
  PRIMARY KEY (delegation_id, step_key)
);

-- 客户端请求幂等账本（跨项目、跨模式唯一；与委托运行状态解耦）。
CREATE TABLE IF NOT EXISTS request_ledger (
  request_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('fast', 'discussion')),
  request_text TEXT NOT NULL,
  plan_json TEXT,
  strict_critic INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_request_ledger_project ON request_ledger(project_id);

CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
  reason TEXT NOT NULL,
  rated_by TEXT NOT NULL CHECK (rated_by IN ('reviewer', 'main', 'user')),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scores_requirement ON scores(requirement_id);
