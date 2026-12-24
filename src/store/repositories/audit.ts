import type Database from "better-sqlite3";
import type { AuditEntry, AuditRecord } from "../../domain/audit.js";
import type { AuditQuery, AuditQueryResult, StorePort } from "../../ports/store.js";
import { type AuditRow, mapAudit, safeJson } from "../rows.js";

export function createAuditRepository(db: Database.Database): StorePort["audit"] {
  return {
    record: (entry: AuditEntry): void => {
      db.prepare(
        `INSERT INTO audit_log (ts, actor_qq, chat_key, project_id, action, detail_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.ts,
        entry.actorQq,
        entry.chatKey,
        entry.projectId,
        entry.action,
        safeJson(entry.detail),
      );
    },
    listRecent: (limit: number): AuditRecord[] => {
      const rows = db
        .prepare("SELECT * FROM audit_log ORDER BY ts DESC, id DESC LIMIT ?")
        .all(limit) as AuditRow[];
      return rows.map(mapAudit);
    },
    query: (input: AuditQuery): AuditQueryResult => {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (input.actorQq !== undefined) {
        clauses.push("actor_qq = ?");
        params.push(input.actorQq);
      }
      if (input.action !== undefined && input.action.length > 0) {
        clauses.push("action = ?");
        params.push(input.action);
      }
      if (input.from !== undefined) {
        clauses.push("ts >= ?");
        params.push(input.from);
      }
      if (input.to !== undefined) {
        clauses.push("ts <= ?");
        params.push(input.to);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS count FROM audit_log ${where}`)
        .get(...params) as { count: number };
      const offset = Math.max(0, input.offset ?? 0);
      const rows = db
        .prepare(`SELECT * FROM audit_log ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
        .all(...params, input.limit, offset) as AuditRow[];
      const actions = (
        db.prepare("SELECT DISTINCT action FROM audit_log ORDER BY action").all() as Array<{
          action: string;
        }>
      ).map((row) => row.action);
      return {
        entries: rows.map(mapAudit),
        total: totalRow.count,
        actions,
      };
    },
    prune: (before: number): number => {
      const result = db.prepare("DELETE FROM audit_log WHERE ts < ?").run(before);
      return result.changes;
    },
  };
}
