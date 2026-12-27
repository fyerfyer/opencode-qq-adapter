import type { Hono } from "hono";
import type { RunStatus } from "../../domain/conversation.js";
import type { AdminService } from "../admin-service.js";
import { AdminError } from "../errors.js";
import {
  type AdminEnv,
  dayKey,
  parseDateKey,
  parseLimit,
  parseOffset,
  parseOptionalQq,
} from "./helpers.js";

const TRACE_STATUSES: ReadonlySet<string> = new Set<RunStatus>([
  "queued",
  "running",
  "waiting_permission",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rejected",
]);

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function registerObservabilityRoutes(api: Hono<AdminEnv>, service: AdminService): void {
  api.get("/audit", (context) => {
    const limit = parseLimit(context.req.query("limit"), 50, 200);
    const offset = parseOffset(context.req.query("offset"));
    const actorQq = parseOptionalQq(context.req.query("actorQq"));
    const action = context.req.query("action")?.trim();
    const fromRaw = context.req.query("from");
    const toRaw = context.req.query("to");
    const from = fromRaw ? parseDateKey(fromRaw, "from").start : undefined;
    const to = toRaw ? parseDateKey(toRaw, "to").end : undefined;
    if (from !== undefined && to !== undefined && from > to) {
      throw new AdminError(400, "invalid_range", "from 不能晚于 to。");
    }
    const result = service.queryAudit({
      limit,
      offset,
      ...(actorQq !== undefined ? { actorQq } : {}),
      ...(action !== undefined && action.length > 0 ? { action } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    });
    return context.json({
      entries: result.entries,
      total: result.total,
      limit,
      offset,
      hasMore: offset + result.entries.length < result.total,
      actions: result.actions,
    });
  });

  api.get("/traces", (context) => {
    const limit = parseLimit(context.req.query("limit"), 50, 200);
    const offset = parseOffset(context.req.query("offset"));
    const actorQq = parseOptionalQq(context.req.query("actorQq"));
    const fromRaw = context.req.query("from");
    const toRaw = context.req.query("to");
    const from = fromRaw ? parseDateKey(fromRaw, "from").start : undefined;
    const to = toRaw ? parseDateKey(toRaw, "to").end : undefined;
    if (from !== undefined && to !== undefined && from > to) {
      throw new AdminError(400, "invalid_range", "from 不能晚于 to。");
    }
    const statusRaw = context.req.query("status")?.trim();
    let status: RunStatus | undefined;
    if (statusRaw !== undefined && statusRaw.length > 0) {
      if (!TRACE_STATUSES.has(statusRaw)) {
        throw new AdminError(400, "invalid_request", "status 不合法。");
      }
      status = statusRaw as RunStatus;
    }
    const projectRaw = context.req.query("projectId")?.trim();
    let projectId: string | undefined;
    if (projectRaw !== undefined && projectRaw.length > 0) {
      if (!PROJECT_ID_PATTERN.test(projectRaw)) {
        throw new AdminError(400, "invalid_request", "projectId 不合法。");
      }
      projectId = projectRaw;
    }
    const result = service.queryTraces({
      limit,
      offset,
      ...(actorQq !== undefined ? { actorQq } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    });
    return context.json({
      entries: result.entries,
      total: result.total,
      limit,
      offset,
      hasMore: offset + result.entries.length < result.total,
      projects: result.projects,
    });
  });

  api.get("/traces/:runId", (context) => {
    const runId = context.req.param("runId");
    if (!RUN_ID_PATTERN.test(runId)) {
      throw new AdminError(400, "invalid_request", "runId 不合法。");
    }
    const detail = service.getTrace(runId);
    if (detail === null) {
      throw new AdminError(404, "trace_not_found", "运行追踪不存在。");
    }
    return context.json(detail);
  });

  api.get("/usage", (context) => {
    const dayParam = context.req.query("day");
    const fromRaw = context.req.query("from");
    const toRaw = context.req.query("to");
    let from: string;
    let to: string;
    if (dayParam !== undefined && dayParam.length > 0) {
      if (
        (fromRaw !== undefined && fromRaw.length > 0) ||
        (toRaw !== undefined && toRaw.length > 0)
      ) {
        throw new AdminError(400, "invalid_range", "day 不能与 from/to 同时使用。");
      }
      parseDateKey(dayParam, "day");
      from = dayParam;
      to = dayParam;
    } else {
      from = fromRaw && fromRaw.length > 0 ? fromRaw : dayKey();
      to = toRaw && toRaw.length > 0 ? toRaw : from;
      const fromRange = parseDateKey(from, "from");
      const toRange = parseDateKey(to, "to");
      if (fromRange.start > toRange.start) {
        throw new AdminError(400, "invalid_range", "from 不能晚于 to。");
      }
      if (toRange.end - fromRange.start > 366 * 24 * 60 * 60 * 1000) {
        throw new AdminError(400, "invalid_range", "日期范围不能超过 366 天。");
      }
    }
    const actorQq = parseOptionalQq(context.req.query("actorQq"));
    const projectId = context.req.query("projectId")?.trim();
    const result = service.queryUsage({
      from,
      to,
      ...(actorQq !== undefined ? { actorQq } : {}),
      ...(projectId !== undefined && projectId.length > 0 ? { projectId } : {}),
    });
    return context.json({
      from,
      to,
      ...(from === to ? { day: from } : {}),
      ...result,
    });
  });
}
