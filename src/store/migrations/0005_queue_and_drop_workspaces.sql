ALTER TABLE runs ADD COLUMN queue_seq INTEGER;
ALTER TABLE runs ADD COLUMN payload_json TEXT;
ALTER TABLE runs ADD COLUMN prompt_receipt_json TEXT;

DROP TABLE IF EXISTS workspaces;
ALTER TABLE conversations DROP COLUMN workspace_id;
ALTER TABLE runs DROP COLUMN workspace_id;
ALTER TABLE audit_log DROP COLUMN workspace_id;
