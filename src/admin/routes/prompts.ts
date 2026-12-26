import type { Hono } from "hono";
import { z } from "zod";
import type { AdminService } from "../admin-service.js";
import { AdminError } from "../errors.js";
import { type AdminEnv, readJson } from "./helpers.js";

export function registerPromptRoutes(api: Hono<AdminEnv>, service: AdminService): void {
  api.get("/prompts", async (context) => context.json(await service.openCode.promptsList()));
  api.get("/prompts/:name", async (context) =>
    context.json(await service.openCode.readPrompt(context.req.param("name"))),
  );
  api.put("/prompts/:name", async (context) => {
    const body = await readJson(
      context,
      z.object({
        content: z.string().max(512 * 1024),
        override: z.boolean().optional(),
      }),
    );
    return context.json(
      await service.openCode.writePrompt(context.req.param("name"), body.content, {
        ...(body.override !== undefined ? { override: body.override } : {}),
      }),
    );
  });
  api.delete("/prompts/:name", async (context) => {
    const rawOverride = context.req.query("override");
    if (rawOverride !== undefined && rawOverride !== "true" && rawOverride !== "false") {
      throw new AdminError(400, "invalid_request", "override 必须是 true 或 false。");
    }
    return context.json(
      await service.openCode.deletePrompt(context.req.param("name"), {
        override: rawOverride === "true",
      }),
    );
  });
  api.get("/prompts/:name/backups", async (context) =>
    context.json({ backups: await service.openCode.promptBackups(context.req.param("name")) }),
  );
  api.put("/prompts/:name/model", async (context) => {
    const body = await readJson(
      context,
      z.object({
        model: z.string().min(1).max(200).regex(/^\S+$/, "模型不能包含空白字符").nullable(),
        override: z.boolean().optional(),
      }),
    );
    return context.json(
      await service.openCode.setPromptModel(context.req.param("name"), body.model, {
        ...(body.override !== undefined ? { override: body.override } : {}),
      }),
    );
  });
  api.get("/prompts/:name/backups/:backup", async (context) =>
    context.json({
      content: await service.openCode.readPromptBackup(
        context.req.param("name"),
        context.req.param("backup"),
      ),
    }),
  );
  api.post("/prompts/:name/restore", async (context) => {
    const body = await readJson(
      context,
      z.object({
        backup: z.string().min(1),
        override: z.boolean().optional(),
      }),
    );
    return context.json(
      await service.openCode.restorePromptBackup(context.req.param("name"), body.backup, {
        ...(body.override !== undefined ? { override: body.override } : {}),
      }),
    );
  });
}
