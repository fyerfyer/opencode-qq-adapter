import type Database from "better-sqlite3";
import type { RunRecord } from "../../domain/conversation.js";
import type { MessageTrigger } from "../../domain/message.js";
import type {
  TraceDetail,
  TraceQuery,
  TraceSpanCreate,
  TraceSpanRecord,
  TraceSpanStatus,
  TraceSpanUpdate,
  TraceSummary,
  TraceSummaryPage,
  TraceUsage,
} from "../../domain/trace.js";
import type { StorePort } from "../../ports/store.js";
import { mapRun, mapTraceSpan, type RunRow, safeJson, type TraceSpanRow } from "../rows.js";

export function createTracesRepository(db: Database.Database): StorePort["traces"] {
  const insertSpan = db.prepare(
    `INSERT INTO trace_spans
       (id, run_id, parent_id, name, kind, status, started_at, ended_at, duration_ms,
        attributes_json, seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  return {
    createSpan: (span: TraceSpanCreate) => {
      insertSpan.run(
        span.id,
        span.runId,
        span.parentId,
        span.name,
        span.kind,
        span.status,
        span.startedAt,
        span.endedAt ?? null,
        span.durationMs ?? null,
        safeJson(span.attributes),
        span.seq,
      );
    },
    updateSpan: (id: string, patch: TraceSpanUpdate) => {
      const sets: string[] = [];
      const values: unknown[] = [];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        values.push(patch.name);
      }
      if (patch.status !== undefined) {
        sets.push("status = ?");
        values.push(patch.status);
      }
      if (patch.endedAt !== undefined) {
        sets.push("ended_at = ?");
        values.push(patch.endedAt);
      }
      if (patch.durationMs !== undefined) {
        sets.push("duration_ms = ?");
        values.push(patch.durationMs);
      }
      if (patch.attributes !== undefined) {
        sets.push("attributes_json = ?");
        values.push(safeJson(patch.attributes));
      }
      if (sets.length === 0) return;
      values.push(id);
      db.prepare(`UPDATE trace_spans SET ${sets.join(", ")} WHERE id = ?`).run(...values);
    },
    get: (runId: string): TraceDetail | null => {
      const run = readRun(db, runId);
      if (run === null) return null;
      const spans = readSpans(db, runId);
      const root = spans.find((span) => span.kind === "run" && span.parentId === null);
      if (root === undefined) return null;
      return {
        run,
        summary: toSummary(run, root, spans),
        spans,
      };
    },
    listSpans: (runId: string): TraceSpanRecord[] => readSpans(db, runId),
    listSummaries: (input: TraceQuery): TraceSummaryPage => {
      const where: string[] = [];
      const params: unknown[] = [];
      if (input.status !== undefined) {
        where.push("r.status = ?");
        params.push(input.status);
      }
      if (input.projectId !== undefined) {
        where.push("r.project_id = ?");
        params.push(input.projectId);
      }
      if (input.actorQq !== undefined) {
        where.push("r.actor_qq = ?");
        params.push(input.actorQq);
      }
      if (input.from !== undefined) {
        where.push("r.started_at >= ?");
        params.push(input.from);
      }
      if (input.to !== undefined) {
        where.push("r.started_at <= ?");
        params.push(input.to);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      const totalRow = db
        .prepare(
          `SELECT COUNT(*) AS total
             FROM runs r
             JOIN trace_spans root
               ON root.run_id = r.id AND root.kind = 'run' AND root.parent_id IS NULL
             ${whereSql}`,
        )
        .get(...params) as { total: number } | undefined;
      const total = totalRow?.total ?? 0;
      const offset = input.offset ?? 0;
      const rows = db
        .prepare(
          `SELECT r.*, root.id AS root_id, root.attributes_json AS root_attributes_json,
                  root.started_at AS root_started_at,
                  (SELECT COUNT(*) FROM trace_spans s WHERE s.run_id = r.id) AS span_count,
                  (SELECT COUNT(*) FROM trace_spans s
                    WHERE s.run_id = r.id AND s.kind = 'tool') AS tool_count
             FROM runs r
             JOIN trace_spans root
               ON root.run_id = r.id AND root.kind = 'run' AND root.parent_id IS NULL
             ${whereSql}
             ORDER BY r.started_at DESC, r.id DESC
             LIMIT ? OFFSET ?`,
        )
        .all(...params, input.limit, offset) as Array<
        RunRow & {
          root_id: string;
          root_attributes_json: string;
          root_started_at: number;
          span_count: number;
          tool_count: number;
        }
      >;
      const entries = rows.map((row) => {
        const run = mapRun(row);
        const root = parseRoot(row.root_id, run.id, row.root_started_at, row.root_attributes_json);
        return toSummary(run, root, undefined, row.span_count, row.tool_count);
      });
      const projects = (
        db
          .prepare(
            `SELECT DISTINCT r.project_id AS project_id
               FROM runs r
               JOIN trace_spans root
                 ON root.run_id = r.id AND root.kind = 'run' AND root.parent_id IS NULL
             ORDER BY r.project_id ASC`,
          )
          .all() as Array<{ project_id: string }>
      ).map((row) => row.project_id);
      return { entries, total, projects };
    },
    closeOpenSpans: (
      runId: string,
      at: number,
      status: TraceSpanStatus,
      closedBy: "run_end" | "recovery" = "run_end",
    ): number => {
      const close = db.transaction((): number => {
        const rows = db
          .prepare("SELECT * FROM trace_spans WHERE run_id = ? AND ended_at IS NULL")
          .all(runId) as TraceSpanRow[];
        const update = db.prepare(
          `UPDATE trace_spans
              SET status = ?, ended_at = ?, duration_ms = ?, attributes_json = ?
            WHERE id = ? AND ended_at IS NULL`,
        );
        let changed = 0;
        for (const row of rows) {
          const span = mapTraceSpan(row);
          const merged = { ...span.attributes, closedBy };
          const durationMs = Math.max(0, at - span.startedAt);
          changed += update.run(status, at, durationMs, safeJson(merged), span.id).changes;
        }
        return changed;
      });
      return close();
    },
    listOpenRunIds: (): string[] => {
      const rows = db
        .prepare(
          "SELECT DISTINCT run_id FROM trace_spans WHERE ended_at IS NULL ORDER BY run_id ASC",
        )
        .all() as Array<{ run_id: string }>;
      return rows.map((row) => row.run_id);
    },
  };
}

function readRun(db: Database.Database, runId: string): RunRecord | null {
  const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(runId) as RunRow | undefined;
  return row === undefined ? null : mapRun(row);
}

function readSpans(db: Database.Database, runId: string): TraceSpanRecord[] {
  const rows = db
    .prepare("SELECT * FROM trace_spans WHERE run_id = ? ORDER BY started_at ASC, seq ASC, id ASC")
    .all(runId) as TraceSpanRow[];
  return rows.map(mapTraceSpan);
}

function parseRoot(
  id: string,
  runId: string,
  startedAt: number,
  attributesJson: string,
): TraceSpanRecord {
  let attributes: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(attributesJson);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      attributes = parsed as Record<string, unknown>;
    }
  } catch {
    attributes = {};
  }
  return {
    id,
    runId,
    parentId: null,
    name: "run",
    kind: "run",
    status: "running",
    startedAt,
    endedAt: null,
    durationMs: null,
    attributes,
    seq: 0,
  };
}

function toSummary(
  run: RunRecord,
  root: TraceSpanRecord,
  spans?: TraceSpanRecord[],
  spanCount?: number,
  toolCount?: number,
): TraceSummary {
  const attrs = root.attributes;
  const durationMs = run.finishedAt !== null ? Math.max(0, run.finishedAt - run.startedAt) : null;
  return {
    runId: run.id,
    chatKey: run.chatKey,
    projectId: run.projectId,
    actorQq: run.actorQq,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs,
    agent: stringOrNull(attrs.agent),
    model: stringOrNull(attrs.model),
    trigger: parseTrigger(attrs.trigger),
    usage: parseUsage(attrs.usage),
    error: run.error ?? stringOrNull(attrs.error),
    stopReason: run.stopReason ?? stringOrNull(attrs.stopReason),
    spanCount: spanCount ?? spans?.length ?? 0,
    toolCount: toolCount ?? spans?.filter((span) => span.kind === "tool").length ?? 0,
    contentStored: attrs.contentStored === true,
  };
}

function parseTrigger(value: unknown): MessageTrigger | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const type = record.type;
  if (type !== "mention" && type !== "reply" && type !== "keyword" && type !== "command") {
    return null;
  }
  return {
    type,
    ...(typeof record.keyword === "string" ? { keyword: record.keyword } : {}),
  };
}

function parseUsage(value: unknown): TraceUsage | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const cost = finiteNumber(record.cost);
  const tokens = record.tokens;
  if (cost === null || tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) {
    return null;
  }
  const rawTokens = tokens as Record<string, unknown>;
  return {
    cost,
    tokens: {
      input: finiteNumber(rawTokens.input) ?? 0,
      output: finiteNumber(rawTokens.output) ?? 0,
      reasoning: finiteNumber(rawTokens.reasoning) ?? 0,
      cacheRead: finiteNumber(rawTokens.cacheRead) ?? 0,
      cacheWrite: finiteNumber(rawTokens.cacheWrite) ?? 0,
    },
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
