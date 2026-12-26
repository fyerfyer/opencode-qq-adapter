import type Database from "better-sqlite3";
import type {
  RunFinish,
  RunPromptReceipt,
  RunRecord,
  RunStatus,
} from "../../domain/conversation.js";
import type { ClaimedRun, StorePort } from "../../ports/store.js";
import { mapRun, type RunRow, safeJson } from "../rows.js";

export function createRunsRepository(db: Database.Database): StorePort["runs"] {
  const insert = db.prepare(
    `INSERT INTO runs
       (id, chat_key, project_id, session_id, actor_qq, status, started_at,
        finished_at, stop_reason, error, usage_json, queue_seq, payload_json, prompt_receipt_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertRun = (record: RunRecord, payloadJson: string | null): void => {
    const seq =
      payloadJson === null
        ? null
        : (
            db.prepare("SELECT COALESCE(MAX(queue_seq), 0) + 1 AS next FROM runs").get() as {
              next: number;
            }
          ).next;
    insert.run(
      record.id,
      record.chatKey,
      record.projectId,
      record.sessionId,
      record.actorQq,
      record.status,
      record.startedAt,
      record.finishedAt,
      record.stopReason,
      record.error,
      record.usageJson,
      seq,
      payloadJson,
      record.promptReceipt ? safeJson(record.promptReceipt) : null,
    );
  };
  return {
    create: (record) => insertRun(record, null),
    enqueue: (record, payloadJson) => insertRun(record, payloadJson),
    claimNextQueued: (): ClaimedRun | null => {
      const claim = db.transaction((): ClaimedRun | null => {
        const row = db
          .prepare(
            `SELECT r.* FROM runs r
             WHERE r.status = 'queued' AND r.payload_json IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM runs a
                 WHERE a.chat_key = r.chat_key
                   AND a.status IN ('running', 'waiting_permission')
               )
             ORDER BY COALESCE(r.queue_seq, 0) ASC, r.started_at ASC, r.id ASC
             LIMIT 1`,
          )
          .get() as RunRow | undefined;
        if (row === undefined) return null;
        const updated = db
          .prepare("UPDATE runs SET status = 'running' WHERE id = ? AND status = 'queued'")
          .run(row.id);
        if (updated.changes !== 1) return null;
        return {
          record: mapRun({ ...row, status: "running" }),
          payloadJson: row.payload_json ?? "",
        };
      });
      return claim();
    },
    getPayload: (id) => {
      const row = db.prepare("SELECT payload_json FROM runs WHERE id = ?").get(id) as
        | { payload_json: string | null }
        | undefined;
      return row?.payload_json ?? null;
    },
    setSession: (id, sessionId) => {
      db.prepare("UPDATE runs SET session_id = ? WHERE id = ?").run(sessionId, id);
    },
    setPromptReceipt: (id, receipt: RunPromptReceipt) => {
      db.prepare("UPDATE runs SET prompt_receipt_json = ? WHERE id = ?").run(safeJson(receipt), id);
    },
    setStatus: (id, status: RunStatus) => {
      db.prepare("UPDATE runs SET status = ? WHERE id = ?").run(status, id);
    },
    finish: (id, finish: RunFinish) => {
      db.prepare(
        `UPDATE runs
         SET status = ?, finished_at = ?, stop_reason = ?, error = ?, usage_json = ?,
             payload_json = NULL
         WHERE id = ?`,
      ).run(
        finish.status,
        finish.finishedAt,
        finish.stopReason ?? null,
        finish.error ?? null,
        finish.usageJson ?? null,
        id,
      );
    },
    get: (id) => {
      const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
      return row ? mapRun(row) : null;
    },
    activeForChat: (chatKey) => {
      const row = db
        .prepare(
          `SELECT * FROM runs
           WHERE chat_key = ? AND status IN ('running', 'waiting_permission', 'queued')
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(chatKey) as RunRow | undefined;
      return row ? mapRun(row) : null;
    },
    activeForSession: (sessionId) => {
      const row = db
        .prepare(
          `SELECT * FROM runs
           WHERE session_id = ? AND status IN ('running', 'waiting_permission')
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(sessionId) as RunRow | undefined;
      return row ? mapRun(row) : null;
    },
    listRecent: (chatKey, limit) => {
      const rows = db
        .prepare("SELECT * FROM runs WHERE chat_key = ? ORDER BY started_at DESC LIMIT ?")
        .all(chatKey, limit) as RunRow[];
      return rows.map(mapRun);
    },
    listRecentAll: (limit) => {
      const rows = db
        .prepare("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?")
        .all(limit) as RunRow[];
      return rows.map(mapRun);
    },
    listByStatus: (status) => {
      const rows = db
        .prepare(
          "SELECT * FROM runs WHERE status = ? ORDER BY COALESCE(queue_seq, 0) ASC, started_at ASC",
        )
        .all(status) as RunRow[];
      return rows.map(mapRun);
    },
    prune: (before: number): number => {
      const result = db
        .prepare(
          `DELETE FROM runs
           WHERE status IN ('completed', 'failed', 'interrupted', 'cancelled', 'rejected')
             AND COALESCE(finished_at, started_at) < ?`,
        )
        .run(before);
      return result.changes;
    },
  };
}
