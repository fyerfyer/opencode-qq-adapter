import type { Hono } from "hono";
import type { AdminService } from "../admin-service.js";
import { AdminError } from "../errors.js";
import type { AdminEnv } from "./helpers.js";

export function registerNapCatRoutes(api: Hono<AdminEnv>, service: AdminService): void {
  api.get("/napcat/login", async (context) => context.json(await service.napcatLogin.snapshot()));

  api.get("/napcat/qrcode", async (context) => {
    const qrcode = await service.napcatLogin.readQrcode();
    if (qrcode === null) {
      throw new AdminError(404, "qrcode_unavailable", "NapCat 登录二维码尚未生成。");
    }
    return context.body(new Uint8Array(qrcode.data), 200, {
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
    });
  });
}
