import { timingSafeEqual } from "node:crypto";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { z } from "zod";
import type { AppConfig } from "../../config/schema.js";
import type { AdminSessionRecord } from "../../domain/admin.js";
import type { AdminService } from "../admin-service.js";
import { AdminError } from "../errors.js";

export const SESSION_COOKIE = "opencode_qq_admin";

export interface AdminVariables {
  session: AdminSessionRecord;
}

export type AdminEnv = { Variables: AdminVariables };
export type AdminContext = Context<AdminEnv>;

export function requireSession(context: AdminContext, service: AdminService): AdminSessionRecord {
  const session = service.auth.session(readSessionToken(context));
  if (session === null) throw new AdminError(401, "unauthorized", "请先登录。");
  return session;
}

export function requireCsrf(context: AdminContext, session: AdminSessionRecord): void {
  requireSameOrigin(context);
  const provided = context.req.header("x-csrf-token") ?? "";
  if (!constantTimeEqual(provided, session.csrfToken)) {
    throw new AdminError(403, "csrf_failed", "CSRF 校验失败，请刷新页面后重试。");
  }
}

export function requireSameOrigin(context: AdminContext): void {
  const origin = context.req.header("origin");
  if (origin === undefined || origin.length === 0) return;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new AdminError(403, "origin_rejected", "Origin 不合法。");
  }
  const host = context.req.header("x-forwarded-host") ?? context.req.header("host");
  if (host === undefined || parsed.host !== host) {
    throw new AdminError(403, "origin_rejected", "拒绝跨站请求。");
  }
}

export function readSessionToken(context: AdminContext): string | undefined {
  return getCookie(context, SESSION_COOKIE);
}

export function setSessionCookie(
  context: AdminContext,
  token: string,
  config: AppConfig,
  expiresAt: number,
): void {
  const maxAge = Math.max(1, Math.floor((expiresAt - Date.now()) / 1000));
  setCookie(context, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/admin",
    maxAge,
    ...(isSecureRequest(context, config) ? { secure: true } : {}),
  });
}

export function clearSessionCookie(context: AdminContext, config: AppConfig): void {
  deleteCookie(context, SESSION_COOKIE, {
    path: "/admin",
    ...(isSecureRequest(context, config) ? { secure: true } : {}),
  });
}

export function clientMeta(
  context: AdminContext,
  config: AppConfig,
): { ip: string | null; userAgent: string | null } {
  let ip: string | null = null;
  if (config.admin.trust_proxy) {
    const forwarded = context.req.header("x-forwarded-for");
    if (forwarded !== undefined) ip = forwarded.split(",")[0]?.trim() ?? null;
  }
  if (ip === null) {
    try {
      ip = getConnInfo(context).remote.address ?? null;
    } catch {
      ip = null;
    }
  }
  return { ip, userAgent: context.req.header("user-agent") ?? null };
}

function isSecureRequest(context: AdminContext, config: AppConfig): boolean {
  try {
    if (new URL(context.req.url).protocol === "https:") return true;
  } catch {
    // Fall through to proxy headers.
  }
  return config.admin.trust_proxy && context.req.header("x-forwarded-proto") === "https";
}

export async function readJson<T>(context: AdminContext, schema: z.ZodType<T>): Promise<T> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    throw new AdminError(400, "invalid_json", "请求体必须是 JSON。");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new AdminError(
      400,
      "invalid_request",
      "请求参数不合法。",
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
    );
  }
  return parsed.data;
}

export function configHash(context: AdminContext): string | undefined {
  const value = context.req.header("x-config-hash");
  return value === undefined || value.length === 0 ? undefined : value;
}

export function validateQq(value: string): string {
  if (!/^\d{5,12}$/.test(value)) {
    throw new AdminError(400, "invalid_qq", "QQ 号必须是 5–12 位数字。");
  }
  return value;
}

export function validateId(value: string, label: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) {
    throw new AdminError(400, "invalid_id", `${label} ID 不合法。`);
  }
  return value;
}

export function parseLimit(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new AdminError(400, "invalid_limit", `limit 必须在 1–${max} 之间。`);
  }
  return parsed;
}

export function isSafeMethod(method: string): boolean {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

export function isLoopback(ip: string | null): boolean {
  // If the adapter cannot expose a peer address, keep the loopback-only default
  // rather than accidentally allowing a remote request.
  if (ip === null) return false;
  return (
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip === "::ffff:127.0.0.1" ||
    ip.startsWith("127.") ||
    ip.startsWith("::ffff:127.")
  );
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

export function dayKey(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function parseOffset(value: string | undefined): number {
  if (value === undefined || value.length === 0) return 0;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new AdminError(400, "invalid_offset", "offset 必须是非负整数。");
  }
  return parsed;
}

export function parseOptionalQq(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const qq = validateQq(value);
  return Number(qq);
}

export function parseDateKey(value: string, label: string): { start: number; end: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    throw new AdminError(400, `invalid_${label}`, "日期格式必须是 YYYY-MM-DD。");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const start = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
    throw new AdminError(400, `invalid_${label}`, "日期不存在。");
  }
  const end = new Date(year, month - 1, day, 23, 59, 59, 999);
  return { start: start.getTime(), end: end.getTime() };
}
