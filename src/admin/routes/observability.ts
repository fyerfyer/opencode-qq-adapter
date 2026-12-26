import type { Hono } from "hono";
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
