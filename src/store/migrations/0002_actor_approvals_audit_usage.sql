ALTER TABLE conversations ADD COLUMN actor_qq INTEGER;
ALTER TABLE runs ADD COLUMN actor_qq INTEGER;

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  short_id TEXT NOT NULL,
  run_id TEXT,
  chat_key TEXT NOT NULL,
  actor_qq INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  permission_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resources_json TEXT NOT NULL,
  message TEXT,
  status TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  replied_at INTEGER,
  replied_by INTEGER,
  decision TEXT,
  qq_message_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS approvals_session_permission
  ON approvals(session_id, permission_id);
CREATE INDEX IF NOT EXISTS approvals_chat_status ON approvals(chat_key, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS approvals_session_status ON approvals(session_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS approvals_chat_short_id
  ON approvals(chat_key, short_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor_qq INTEGER,
  chat_key TEXT,
  project_id TEXT,
  workspace_id TEXT,
  action TEXT NOT NULL,
  detail_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_log_ts ON audit_log(ts DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor_ts ON audit_log(actor_qq, ts DESC);

CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL,
  actor_qq INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  prompts INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, actor_qq, project_id)
);

CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor_qq INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_events_lookup ON usage_events(actor_qq, kind, ts);
CREATE INDEX IF NOT EXISTS usage_events_ts ON usage_events(ts);
