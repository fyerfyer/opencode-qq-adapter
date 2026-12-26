import type { Hono } from "hono";
import { z } from "zod";
import { type AppConfig, projectSchema, triggersSchema, userSchema } from "../../config/schema.js";
import type { AdminService } from "../admin-service.js";
import { type AdminEnv, configHash, readJson, validateId, validateQq } from "./helpers.js";

export interface ConfigRoutesOptions {
  service: AdminService;
  config: AppConfig;
  version: string;
}

export function registerConfigRoutes(api: Hono<AdminEnv>, options: ConfigRoutesOptions): void {
  const { service, config, version } = options;

  api.get("/meta", (context) =>
    context.json({
      version,
      configPath: service.configPath,
      promptRoot: service.openCode.root,
      openCodeConfigDir: service.openCode.configDir,
      admin: {
        allowRemote: config.admin.allow_remote,
        sessionHours: config.admin.session_hours,
      },
      features: config.features,
      defaultProject: config.default_project,
      plugins: service.plugins(),
    }),
  );

  api.get("/overview", async (context) => context.json(await service.overview()));

  api.get("/connections", async (context) =>
    context.json(await service.connectionService.snapshot()),
  );

  api.put("/connections/napcat", async (context) => {
    const body = await readJson(
      context,
      z.object({
        url: z.string().min(1).max(2000),
        accessToken: z.string().max(4096).optional(),
        expectedEnvHash: z.string().nullable().optional(),
      }),
    );
    return context.json(
      await service.connectionService.saveNapcat({
        url: body.url,
        ...(body.accessToken !== undefined ? { accessToken: body.accessToken } : {}),
        ...(body.expectedEnvHash !== undefined ? { expectedEnvHash: body.expectedEnvHash } : {}),
      }),
    );
  });

  api.get("/access", async (context) => context.json(await service.settings.access()));

  api.put("/users/:qq", async (context) => {
    const qq = validateQq(context.req.param("qq"));
    const user = await readJson(context, userSchema);
    const result = await service.settings.upsertUser(qq, user, configHash(context));
    return context.json(result);
  });
  api.delete("/users/:qq", async (context) => {
    const qq = validateQq(context.req.param("qq"));
    const result = await service.settings.deleteUser(qq, configHash(context));
    return context.json(result);
  });

  api.put("/projects/:id", async (context) => {
    const id = validateId(context.req.param("id"), "project");
    const project = await readJson(context, projectSchema);
    const result = await service.settings.upsertProject(id, project, configHash(context));
    return context.json(result);
  });
  api.delete("/projects/:id", async (context) => {
    const id = validateId(context.req.param("id"), "project");
    const result = await service.settings.deleteProject(id, configHash(context));
    return context.json(result);
  });
  api.put("/settings/default-project", async (context) => {
    const body = await readJson(context, z.object({ projectId: z.string().min(1).nullable() }));
    const result = await service.settings.setDefaultProject(body.projectId, configHash(context));
    return context.json(result);
  });

  api.get("/models", async (context) => {
    const projectId = context.req.query("projectId");
    return context.json({ models: await service.openCode.listModels(projectId) });
  });

  api.get("/agents", async (context) => {
    const projectId = context.req.query("projectId");
    return context.json({ agents: await service.openCode.listAgents(projectId) });
  });

  api.get("/config", async (context) => context.json(await service.settings.readConfig()));
  api.put("/config", async (context) => {
    const body = await readJson(
      context,
      z.object({
        content: z.string().max(2 * 1024 * 1024),
        expectedHash: z.string().optional(),
      }),
    );
    return context.json(await service.settings.saveConfig(body.content, body.expectedHash));
  });
  api.post("/config/reload", async (context) => context.json(await service.reloadConfig()));

  api.get("/triggers", async (context) => context.json(await service.settings.triggers()));
  api.put("/triggers", async (context) => {
    const body = await readJson(context, z.object({ triggers: triggersSchema }));
    return context.json(await service.settings.saveTriggers(body.triggers, configHash(context)));
  });
}
