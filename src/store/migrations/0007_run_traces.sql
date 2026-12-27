CREATE TABLE IF NOT EXISTS trace_spans (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  parent_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER,
  attributes_json TEXT NOT NULL,
  seq INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS trace_spans_run_order
  ON trace_spans(run_id, started_at, seq);

CREATE INDEX IF NOT EXISTS trace_spans_run_parent
  ON trace_spans(run_id, parent_id);
