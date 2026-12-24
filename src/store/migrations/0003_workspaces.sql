ALTER TABLE conversations ADD COLUMN workspace_id TEXT;
ALTER TABLE runs ADD COLUMN workspace_id TEXT;

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  branch TEXT,
  owner_chat_key TEXT,
  status TEXT NOT NULL,
  locked_by_run_id TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  metadata_json TEXT
);
CREATE INDEX IF NOT EXISTS workspaces_project_status ON workspaces(project_id, status);
CREATE INDEX IF NOT EXISTS workspaces_lease ON workspaces(lease_expires_at);
