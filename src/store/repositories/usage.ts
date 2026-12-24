import type Database from "better-sqlite3";
import type { DailyUsage } from "../../domain/audit.js";
import type {
  StorePort,
  UsageDayTotal,
  UsageDelta,
  UsageRangeQuery,
  UsageRangeResult,
} from "../../ports/store.js";
import { emptyUsage, mapUsage, type UsageRow } from "../rows.js";

export function createUsageRepository(db: Database.Database): StorePort["usage"] {
  return {
    recordPrompt: (day: string, actorQq: number, projectId: string): void => {
      db.prepare(
        `INSERT INTO usage_daily (day, actor_qq, project_id, prompts, input_tokens, output_tokens, cost_usd)
         VALUES (?, ?, ?, 1, 0, 0, 0)
         ON CONFLICT(day, actor_qq, project_id) DO UPDATE SET prompts = prompts + 1`,
      ).run(day, actorQq, projectId);
    },
    addRunUsage: (day: string, actorQq: number, projectId: string, usage: UsageDelta): void => {
      db.prepare(
        `INSERT INTO usage_daily (day, actor_qq, project_id, prompts, input_tokens, output_tokens, cost_usd)
         VALUES (?, ?, ?, 0, ?, ?, ?)
         ON CONFLICT(day, actor_qq, project_id) DO UPDATE SET
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cost_usd = cost_usd + excluded.cost_usd`,
      ).run(day, actorQq, projectId, usage.inputTokens, usage.outputTokens, usage.costUsd);
    },
    getDaily: (day: string, actorQq: number, projectId: string): DailyUsage => {
      const row = db
        .prepare("SELECT * FROM usage_daily WHERE day = ? AND actor_qq = ? AND project_id = ?")
        .get(day, actorQq, projectId) as UsageRow | undefined;
      return row ? mapUsage(row) : emptyUsage(day, actorQq, projectId);
    },
    getActorDaily: (day: string, actorQq: number): DailyUsage => {
      const row = db
        .prepare(
          `SELECT ?, ?, '', COALESCE(SUM(prompts), 0) AS prompts,
                  COALESCE(SUM(input_tokens), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(cost_usd), 0) AS cost_usd
           FROM usage_daily WHERE day = ? AND actor_qq = ?`,
        )
        .get(day, actorQq, day, actorQq) as UsageRow;
      return mapUsage({ ...row, project_id: "" });
    },
    getProjectDaily: (day: string, projectId: string): DailyUsage => {
      const row = db
        .prepare(
          `SELECT ?, NULL, ?, COALESCE(SUM(prompts), 0) AS prompts,
                  COALESCE(SUM(input_tokens), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(cost_usd), 0) AS cost_usd
           FROM usage_daily WHERE day = ? AND project_id = ?`,
        )
        .get(day, projectId, day, projectId) as UsageRow;
      return mapUsage({ ...row, actor_qq: 0 });
    },
    listDaily: (day: string): DailyUsage[] => {
      const rows = db
        .prepare("SELECT * FROM usage_daily WHERE day = ? ORDER BY cost_usd DESC, prompts DESC")
        .all(day) as UsageRow[];
      return rows.map(mapUsage);
    },
    queryRange: (input: UsageRangeQuery): UsageRangeResult => {
      const filterClauses = ["day >= ?", "day <= ?"];
      const filterParams: Array<string | number> = [input.from, input.to];
      if (input.actorQq !== undefined) {
        filterClauses.push("actor_qq = ?");
        filterParams.push(input.actorQq);
      }
      if (input.projectId !== undefined && input.projectId.length > 0) {
        filterClauses.push("project_id = ?");
        filterParams.push(input.projectId);
      }
      const rows = db
        .prepare(
          `SELECT * FROM usage_daily WHERE ${filterClauses.join(" AND ")}
           ORDER BY day ASC, cost_usd DESC, prompts DESC`,
        )
        .all(...filterParams) as UsageRow[];
      const mapped = rows.map(mapUsage);
      const daysMap = new Map<string, UsageDayTotal>();
      const total = { prompts: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      for (const row of mapped) {
        let day = daysMap.get(row.day);
        if (day === undefined) {
          day = { day: row.day, prompts: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
          daysMap.set(row.day, day);
        }
        day.prompts += row.prompts;
        day.inputTokens += row.inputTokens;
        day.outputTokens += row.outputTokens;
        day.costUsd += row.costUsd;
        total.prompts += row.prompts;
        total.inputTokens += row.inputTokens;
        total.outputTokens += row.outputTokens;
        total.costUsd += row.costUsd;
      }
      const actors = (
        db
          .prepare(
            "SELECT DISTINCT actor_qq FROM usage_daily WHERE day >= ? AND day <= ? ORDER BY actor_qq",
          )
          .all(input.from, input.to) as Array<{ actor_qq: number }>
      ).map((row) => row.actor_qq);
      const projects = (
        db
          .prepare(
            "SELECT DISTINCT project_id FROM usage_daily WHERE day >= ? AND day <= ? ORDER BY project_id",
          )
          .all(input.from, input.to) as Array<{ project_id: string }>
      ).map((row) => row.project_id);
      return {
        rows: mapped,
        days: [...daysMap.values()],
        total,
        actors,
        projects,
      };
    },
    recordEvent: (ts: number, actorQq: number, projectId: string, kind: string): void => {
      db.prepare(
        "INSERT INTO usage_events (ts, actor_qq, project_id, kind) VALUES (?, ?, ?, ?)",
      ).run(ts, actorQq, projectId, kind);
    },
    countEvents: (actorQq: number, kind: string, since: number): number => {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS count FROM usage_events WHERE actor_qq = ? AND kind = ? AND ts >= ?",
        )
        .get(actorQq, kind, since) as { count: number };
      return row.count;
    },
    pruneEvents: (before: number): number => {
      const result = db.prepare("DELETE FROM usage_events WHERE ts < ?").run(before);
      return result.changes;
    },
  };
}
