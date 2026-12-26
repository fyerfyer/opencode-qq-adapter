import { Hono } from "hono";
import type { Logger } from "pino";
import type { AppConfig } from "../../config/schema.js";
import type { AdminService } from "../admin-service.js";
import { registerProtectedAuthRoutes, registerPublicAuthRoutes } from "./auth.js";
import { registerConfigRoutes } from "./config.js";
import type { AdminEnv } from "./helpers.js";
import { installAdminGuards, installErrorBoundary, installSessionGuard } from "./middleware.js";
import { registerNapCatRoutes } from "./napcat.js";
import { registerObservabilityRoutes } from "./observability.js";
import { registerOpenCodeRoutes } from "./opencode.js";
import { registerPluginRoutes } from "./plugins.js";
import { registerPromptRoutes } from "./prompts.js";

export interface AdminRoutesOptions {
  service: AdminService;
  config: AppConfig;
  version: string;
  logger: Logger;
}

/**
 * `/admin/api` Hono app. Authentication, CSRF and loopback checks live here so
 * every route (including future plugin pages) shares one boundary.
 */
export function createAdminApi(options: AdminRoutesOptions): Hono<AdminEnv> {
  const { service, config, version, logger } = options;
  const api = new Hono<AdminEnv>();

  installAdminGuards(api, config);
  registerPublicAuthRoutes(api, { service, config });
  installSessionGuard(api, service);
  registerProtectedAuthRoutes(api, { service, config });
  registerConfigRoutes(api, { service, config, version });
  registerOpenCodeRoutes(api, service);
  registerPromptRoutes(api, service);
  registerNapCatRoutes(api, service);
  registerObservabilityRoutes(api, service);
  registerPluginRoutes(api, service);
  installErrorBoundary(api, logger);

  return api;
}
