CREATE TABLE IF NOT EXISTS conversations (
  chat_key TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT,
  agent TEXT,
  model TEXT,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  chat_key TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  stop_reason TEXT,
  error TEXT,
  usage_json TEXT
);
CREATE INDEX IF NOT EXISTS runs_chat_started ON runs(chat_key, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_status ON runs(status);

CREATE TABLE IF NOT EXISTS seen_messages (
  message_id TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS seen_messages_seen_at ON seen_messages(seen_at);
