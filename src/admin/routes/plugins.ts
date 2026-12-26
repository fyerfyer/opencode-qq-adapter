import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AdminService } from "../admin-service.js";
import { AdminError } from "../errors.js";
import { type AdminEnv, configHash, readJson, validateId } from "./helpers.js";

export function registerPluginRoutes(api: Hono<AdminEnv>, service: AdminService): void {
  api.get("/plugins", (context) => context.json(service.pluginService.catalog()));

  api.get("/plugins/:id/options", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    return context.json(await service.pluginService.options(id));
  });

  api.put("/plugins/:id/options", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    const body = await readJson(
      context,
      z.object({
        options: z.record(z.string(), z.unknown()),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(
      await service.savePluginOptions(id, body.options, body.expectedHash ?? configHash(context)),
    );
  });

  api.put("/plugins/:id/enabled", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    const body = await readJson(
      context,
      z.object({
        enabled: z.boolean(),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(
      await service.setPluginEnabled(id, body.enabled, body.expectedHash ?? configHash(context)),
    );
  });

  api.put("/plugins/:id/secrets", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    const body = await readJson(
      context,
      z.object({
        key: z.string().min(1).max(200),
        value: z.string().min(1).max(4096),
        expectedEnvHash: z.string().nullable().optional(),
      }),
    );
    return context.json(
      await service.connectionService.savePluginSecret(id, {
        key: body.key,
        value: body.value,
        ...(body.expectedEnvHash !== undefined ? { expectedEnvHash: body.expectedEnvHash } : {}),
      }),
    );
  });

  api.get("/plugins/:id/ui", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    return context.json(service.pluginService.uiPage(id));
  });

  api.get("/plugins/:id/ui/:pageId", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    return context.json(service.pluginService.uiPage(id, context.req.param("pageId")));
  });

  api.post(
    "/plugins/install/preview",
    bodyLimit({
      maxSize: 24 * 1024 * 1024,
      onError: () => {
        throw new AdminError(413, "plugin_archive_too_large", "插件包不能超过 20 MiB。");
      },
    }),
    async (context) => {
      const body = await context.req.parseBody();
      const file = body.file;
      if (!(file instanceof File)) {
        throw new AdminError(400, "missing_file", "请上传 ZIP 插件包。");
      }
      return context.json(await service.pluginService.previewUpload(file));
    },
  );

  api.post("/plugins/install", async (context) => {
    const body = await readJson(
      context,
      z.object({
        uploadId: z.string().uuid(),
        enable: z.boolean().default(true),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(
      await service.installPluginUpload(
        body.uploadId,
        body.enable,
        body.expectedHash ?? configHash(context),
      ),
    );
  });

  api.post("/plugins/local/preview", async (context) => {
    const body = await readJson(
      context,
      z.object({
        path: z.string().min(1).max(2000),
      }),
    );
    return context.json(await service.pluginService.previewLocal(body.path));
  });

  api.post("/plugins/local/install", async (context) => {
    const body = await readJson(
      context,
      z.object({
        path: z.string().min(1).max(2000),
        enable: z.boolean().default(true),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(
      await service.installLocalPlugin(
        body.path,
        body.enable,
        body.expectedHash ?? configHash(context),
      ),
    );
  });

  api.post("/plugins/:id/reload", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    return context.json(await service.reloadPlugin(id));
  });

  api.post("/plugins/:id/rollback", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    return context.json(await service.rollbackPlugin(id));
  });

  api.post("/plugins/:id/uninstall", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    const body = await readJson(
      context,
      z.object({
        deleteData: z.boolean().default(false),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(
      await service.uninstallPlugin(id, body.deleteData, body.expectedHash ?? configHash(context)),
    );
  });

  api.all("/plugins/:id/*", async (context) => {
    const id = validateId(context.req.param("id"), "plugin");
    const prefix = `/admin/api/plugins/${id}`;
    const path = context.req.path.startsWith(prefix)
      ? context.req.path.slice(prefix.length) || "/"
      : "/";
    const session = context.get("session");
    const result = await service.pluginService.dispatch(id, context.req.raw, path, {
      username: session.username,
    });
    if (result instanceof Response) {
      const headers = new Headers(result.headers);
      if (!headers.has("cache-control")) headers.set("cache-control", "private, no-store");
      headers.set("x-content-type-options", "nosniff");
      const contentType = headers.get("content-type") ?? "";
      if (contentType.includes("text/html")) {
        throw new AdminError(415, "plugin_html_forbidden", "插件管理接口不能返回 HTML。");
      }
      return new Response(result.body, {
        status: result.status,
        statusText: result.statusText,
        headers,
      });
    }
    return context.json(result);
  });
}
