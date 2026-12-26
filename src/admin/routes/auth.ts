import type { Hono } from "hono";
import { z } from "zod";
import type { AppConfig } from "../../config/schema.js";
import type { AdminService } from "../admin-service.js";
import {
  type AdminEnv,
  clearSessionCookie,
  clientMeta,
  readJson,
  readSessionToken,
  requireCsrf,
  requireSameOrigin,
  requireSession,
  setSessionCookie,
} from "./helpers.js";

export interface AdminAuthRoutesOptions {
  service: AdminService;
  config: AppConfig;
}

/** Auth routes available before a session exists. */
export function registerPublicAuthRoutes(
  api: Hono<AdminEnv>,
  options: AdminAuthRoutesOptions,
): void {
  const { service, config } = options;

  api.get("/auth/session", (context) => {
    const token = readSessionToken(context);
    const session = service.auth.session(token);
    if (session === null) {
      return context.json({ authenticated: false }, 401);
    }
    const account = service.auth.account();
    return context.json({
      authenticated: true,
      username: session.username,
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt,
      mustChangePassword: account?.mustChangePassword ?? false,
    });
  });

  api.post("/auth/login", async (context) => {
    requireSameOrigin(context);
    const body = await readJson(context, z.object({ password: z.string().min(1).max(1024) }));
    const meta = clientMeta(context, config);
    const result = await service.login(body.password, meta);
    if (!result.ok) {
      if (result.reason === "rate_limited") {
        const seconds = Math.ceil((result.retryAfterMs ?? 0) / 1000);
        context.header("Retry-After", String(seconds));
        return context.json(
          { error: "rate_limited", message: `登录尝试过多，请 ${seconds} 秒后再试。` },
          429,
        );
      }
      return context.json({ error: "invalid_credentials", message: "密码不正确。" }, 401);
    }
    setSessionCookie(context, result.token, config, result.expiresAt);
    return context.json({
      authenticated: true,
      username: result.username,
      csrfToken: result.csrfToken,
      expiresAt: result.expiresAt,
      mustChangePassword: result.mustChangePassword,
    });
  });

  api.post("/auth/logout", (context) => {
    const session = requireSession(context, service);
    requireCsrf(context, session);
    service.logout(readSessionToken(context));
    clearSessionCookie(context, config);
    return context.json({ ok: true });
  });
}

/** Auth routes that require the shared session/CSRF guard. */
export function registerProtectedAuthRoutes(
  api: Hono<AdminEnv>,
  options: AdminAuthRoutesOptions,
): void {
  const { service, config } = options;

  api.post("/auth/password", async (context) => {
    const body = await readJson(
      context,
      z.object({
        currentPassword: z.string().min(1).max(1024),
        newPassword: z.string().min(10).max(1024),
      }),
    );
    const result = await service.changePassword(
      body.currentPassword,
      body.newPassword,
      readSessionToken(context) ?? "",
      clientMeta(context, config),
    );
    return context.json(result);
  });
}
