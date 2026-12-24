import type { Hono } from "hono";
import { z } from "zod";
import type { AdminService } from "../service.js";
import { type AdminEnv, configHash, readJson } from "./helpers.js";

export function registerOpenCodeRoutes(api: Hono<AdminEnv>, service: AdminService): void {
  api.post("/opencode/reload", async (context) =>
    context.json(await service.openCodeReload.reloadOpenCode()),
  );

  api.get("/opencode/resources", async (context) =>
    context.json(await service.openCodeResources.snapshot()),
  );

  api.put("/opencode/mcp/:name", async (context) => {
    const body = await readJson(
      context,
      z.object({
        config: z.unknown(),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(
      await service.saveOpenCodeMcpServer(
        context.req.param("name"),
        body.config,
        body.expectedHash ?? configHash(context),
      ),
    );
  });

  api.delete("/opencode/mcp/:name", async (context) =>
    context.json(
      await service.deleteOpenCodeMcpServer(
        context.req.param("name"),
        context.req.query("expectedHash") ?? configHash(context),
      ),
    ),
  );

  api.post("/opencode/mcp/import", async (context) => {
    const body = await readJson(
      context,
      z.object({
        servers: z.record(z.string(), z.unknown()),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(
      await service.importOpenCodeMcpServers(
        body.servers,
        body.expectedHash ?? configHash(context),
      ),
    );
  });

  api.put("/opencode/skills/sources", async (context) => {
    const body = await readJson(
      context,
      z.object({
        sources: z.array(z.string()),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(
      await service.saveOpenCodeSkillSources(
        body.sources,
        body.expectedHash ?? configHash(context),
      ),
    );
  });

  api.post("/opencode/skills", async (context) => {
    const body = await readJson(
      context,
      z.object({
        id: z.string(),
        content: z.string(),
        overwrite: z.boolean().optional(),
      }),
    );
    return context.json(await service.createOpenCodeSkill(body.id, body.content, body.overwrite));
  });

  api.put("/opencode/skills/:id/enabled", async (context) => {
    const body = await readJson(context, z.object({ enabled: z.boolean() }));
    return context.json(
      await service.setOpenCodeSkillEnabled(context.req.param("id"), body.enabled),
    );
  });

  api.put("/opencode/skills/:id", async (context) => {
    const body = await readJson(context, z.object({ content: z.string() }));
    return context.json(await service.updateOpenCodeSkill(context.req.param("id"), body.content));
  });

  api.delete("/opencode/skills/:id", async (context) =>
    context.json(await service.deleteOpenCodeSkill(context.req.param("id"))),
  );
}
