import type { Hono } from "hono";
import type { Logger } from "pino";
import { ZodError } from "zod";
import type { AppConfig } from "../../config/schema.js";
import type { AdminService } from "../admin-service.js";
import { mapAdminError } from "../errors.js";
import {
  type AdminEnv,
  clientMeta,
  isLoopback,
  isSafeMethod,
  requireCsrf,
  requireSession,
} from "./helpers.js";

/** Global security headers, admin switch and loopback-only guard. */
export function installAdminGuards(api: Hono<AdminEnv>, config: AppConfig): void {
  api.use("*", async (context, next) => {
    if (!config.admin.enabled) {
      return context.json({ error: "admin_disabled", message: "Admin WebUI 已禁用。" }, 404);
    }
    context.header("Cache-Control", "no-store");
    context.header("X-Content-Type-Options", "nosniff");
    context.header("X-Frame-Options", "DENY");
    context.header("Referrer-Policy", "no-referrer");
    const meta = clientMeta(context, config);
    if (!config.admin.allow_remote && !isLoopback(meta.ip)) {
      return context.json(
        { error: "forbidden_remote", message: "Admin WebUI 只允许本机访问。" },
        403,
      );
    }
    await next();
  });
}

/** Session + CSRF guard shared by every route registered after it. */
export function installSessionGuard(api: Hono<AdminEnv>, service: AdminService): void {
  api.use("*", async (context, next) => {
    const session = requireSession(context, service);
    if (!isSafeMethod(context.req.method)) requireCsrf(context, session);
    context.set("session", session);
    await next();
  });
}

export function installErrorBoundary(api: Hono<AdminEnv>, logger: Logger): void {
  api.notFound((context) => context.json({ error: "not_found" }, 404));
  api.onError((error, context) => {
    const mapped = mapAdminError(error);
    if (mapped !== null) {
      return context.json(
        mapped.details === undefined
          ? { error: mapped.code, message: mapped.message }
          : { error: mapped.code, message: mapped.message, details: mapped.details },
        mapped.status,
      );
    }
    if (error instanceof ZodError) {
      return context.json(
        {
          error: "invalid_request",
          message: "请求参数不合法。",
          details: error.issues.map(
            (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
          ),
        },
        400,
      );
    }
    logger.error({ err: error, path: context.req.path }, "Admin API request failed");
    return context.json({ error: "internal_error", message: "管理接口发生内部错误。" }, 500);
  });
}
