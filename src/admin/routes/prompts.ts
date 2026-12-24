import type { Hono } from "hono";
import { z } from "zod";
import type { AdminService } from "../service.js";
import { type AdminEnv, readJson } from "./helpers.js";

export function registerPromptRoutes(api: Hono<AdminEnv>, service: AdminService): void {
  api.get("/prompts", async (context) => context.json(await service.promptsList()));
  api.get("/prompts/:name", async (context) =>
    context.json(await service.readPrompt(context.req.param("name"))),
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
      await service.writePrompt(context.req.param("name"), body.content, {
        ...(body.override !== undefined ? { override: body.override } : {}),
      }),
    );
  });
  api.get("/prompts/:name/backups", async (context) =>
    context.json({ backups: await service.promptBackups(context.req.param("name")) }),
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
      await service.setPromptModel(context.req.param("name"), body.model, {
        ...(body.override !== undefined ? { override: body.override } : {}),
      }),
    );
  });
  api.get("/prompts/:name/backups/:backup", async (context) =>
    context.json({
      content: await service.readPromptBackup(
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
      await service.restorePromptBackup(context.req.param("name"), body.backup, {
        ...(body.override !== undefined ? { override: body.override } : {}),
      }),
    );
  });
}
