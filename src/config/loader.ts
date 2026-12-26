import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import semver from "semver";
import { parse as parseYaml } from "yaml";
import type { ZodError } from "zod";
import { isChatProjectId, materializeChatProject } from "../chat/project.js";
import { isPathInside } from "../util/path.js";
import { type AppConfig, configSchema, type ProjectConfig } from "./schema.js";

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export class ConfigError extends Error {
  readonly code: "read" | "yaml" | "env" | "schema" | "semantic";
  readonly details: string[];

  constructor(code: ConfigError["code"], message: string, details: string[] = []) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
    this.details = details;
  }
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  /** Resolve and verify project directories. Enabled for `start` and `doctor`. */
  checkPaths?: boolean;
  /** Base directory used for relative paths. Defaults to the config file directory. */
  baseDir?: string;
}

export interface LoadedConfig {
  config: AppConfig;
  path: string;
  baseDir: string;
  warnings: string[];
}

export async function loadConfig(
  configPath: string,
  options: LoadConfigOptions = {},
): Promise<LoadedConfig> {
  const absolutePath = resolve(configPath);
  let source: string;
  try {
    source = await readFile(absolutePath, "utf8");
  } catch (error) {
    throw new ConfigError("read", `Unable to read configuration file: ${absolutePath}`, [
      error instanceof Error ? error.message : String(error),
    ]);
  }

  return parseConfigSource(source, absolutePath, options);
}

/**
 * Validate an in-memory configuration source without touching the filesystem.
 * Used by the admin editor so a bad save never replaces a working config.
 */
export async function parseConfigSource(
  source: string,
  configPath: string,
  options: LoadConfigOptions = {},
): Promise<LoadedConfig> {
  const absolutePath = resolve(configPath);
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (error) {
    throw new ConfigError("yaml", `Invalid YAML in ${absolutePath}`, [
      error instanceof Error ? error.message : String(error),
    ]);
  }

  const migrated = migrateConfigVersion(raw);
  const missingEnv = new Set<string>();
  const expanded = expandEnv(migrated.value, options.env ?? process.env, missingEnv, "");
  if (missingEnv.size > 0) {
    throw new ConfigError(
      "env",
      "Missing environment variables referenced by configuration",
      [...missingEnv].sort().map((name) => `\${${name}}`),
    );
  }
  const normalized = normalizeNullSections(expanded);
  const parsed = configSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new ConfigError(
      "schema",
      "Configuration does not match schema",
      formatZodError(parsed.error),
    );
  }

  const baseDir = options.baseDir ? resolve(options.baseDir) : dirname(absolutePath);
  const warnings = [
    ...migrated.warnings,
    ...(await resolveAndValidate(parsed.data, baseDir, options.checkPaths ?? false)),
  ];
  return {
    config: parsed.data,
    path: absolutePath,
    baseDir,
    warnings,
  };
}

/**
 * Explicit V2 -> V3 migration. Old model/project-model fields and OpenCode
 * `ensure` service settings were removed in favor of Agent frontmatter models
 * and an externally managed OpenCode service. Each dropped field produces a
 * warning instead of silently disappearing.
 */
function migrateConfigVersion(raw: unknown): { value: unknown; warnings: string[] } {
  const warnings: string[] = [];
  if (!isRecord(raw) || raw.version !== 2) return { value: raw, warnings };
  const document = structuredClone(raw) as Record<string, unknown>;
  document.version = 3;
  warnings.push("配置版本 2 已迁移到版本 3。");

  const removeField = (container: unknown, key: string, label: string): void => {
    if (!isRecord(container) || !Object.hasOwn(container, key)) return;
    delete container[key];
    warnings.push(`${label} 已移除（配置 v3），已忽略。`);
  };

  if (isRecord(document.projects)) {
    for (const [projectId, project] of Object.entries(document.projects)) {
      removeField(project, "model", `projects.${projectId}.model`);
    }
  }
  removeField(document.chat, "model", "chat.model");
  if (isRecord(document.opencode)) {
    removeField(document.opencode, "default_model", "opencode.default_model");
    if (isRecord(document.opencode.service)) {
      removeField(document.opencode.service, "command", "opencode.service.command");
      removeField(
        document.opencode.service,
        "manage_lifecycle",
        "opencode.service.manage_lifecycle",
      );
      if (document.opencode.service.mode === "ensure") {
        document.opencode.service.mode = "external";
        warnings.push('opencode.service.mode "ensure" 已移除（配置 v3），已迁移为 "external"。');
      }
    }
  }
  return { value: document, warnings };
}

function expandEnv(
  value: unknown,
  env: NodeJS.ProcessEnv,
  missing: Set<string>,
  path: string,
): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_PATTERN, (_match, name: string, fallback: string | undefined) => {
      const replacement = env[name];
      if (replacement !== undefined) return replacement;
      if (fallback !== undefined) return fallback;
      missing.add(name);
      return "";
    });
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => expandEnv(item, env, missing, `${path}[${index}]`));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        expandEnv(item, env, missing, `${path}.${key}`),
      ]),
    );
  }
  return value;
}

const NULLABLE_SECTIONS = new Set([
  "server",
  "onebot",
  "reconnect",
  "napcat",
  "opencode",
  "service",
  "security",
  "rate_limit",
  "budgets",
  "users",
  "groups",
  "triggers",
  "projects",
  "plugins",
  "notifications",
  "owner_alerts",
  "admin",
  "logging",
  "features",
  "qq",
  "chat",
  "storage",
]);

/** `key:` with only comments in YAML parses as null; treat known sections as empty objects. */
function normalizeNullSections(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeNullSections);
  if (value === null || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null && NULLABLE_SECTIONS.has(key)) {
      result[key] = {};
    } else {
      result[key] = normalizeNullSections(item);
    }
  }
  return result;
}

function formatZodError(error: ZodError): string[] {
  return error.issues.map((issue) => {
    const location = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${location}: ${issue.message}`;
  });
}

async function resolveAndValidate(
  config: AppConfig,
  baseDir: string,
  checkPaths: boolean,
): Promise<string[]> {
  const warnings: string[] = [];
  const errors: string[] = [];

  config.storage.database_path = resolvePath(baseDir, config.storage.database_path);
  config.storage.inbox_dir = resolvePath(baseDir, config.storage.inbox_dir);
  config.storage.plugins_dir = resolvePath(baseDir, config.storage.plugins_dir);
  if (config.napcat.data_dir !== null) {
    config.napcat.data_dir = resolvePath(baseDir, config.napcat.data_dir);
  }
  if (config.opencode.config_dir !== null) {
    config.opencode.config_dir = resolvePath(baseDir, config.opencode.config_dir);
  }
  config.security.allowed_roots = config.security.allowed_roots.map((root) =>
    resolvePath(baseDir, root),
  );
  if (config.chat.path !== null) {
    config.chat.path = resolvePath(baseDir, config.chat.path);
  }
  materializeChatProject(config);

  for (const [id, plugin] of Object.entries(config.plugins)) {
    if (plugin.path === undefined) continue;
    plugin.path = resolvePath(baseDir, plugin.path);
    if (checkPaths) {
      const pathError = await verifyPluginPath(plugin.path);
      if (pathError) errors.push(`plugins.${id}.path: ${pathError}`);
    }
  }

  const projectIds = new Set(Object.keys(config.projects));
  const configuredProjectCount = [...projectIds].filter((id) => !isChatProjectId(id)).length;
  if (configuredProjectCount === 0 && !config.chat.enabled) {
    warnings.push(
      "No projects configured. Prompt handling will be unavailable until a project is added.",
    );
  }

  if (config.default_project !== null) {
    const defaultProject = config.projects[config.default_project];
    if (defaultProject === undefined) {
      errors.push(`default_project '${config.default_project}' does not exist in projects`);
    } else if (defaultProject.hidden) {
      errors.push(`default_project '${config.default_project}' is an internal project`);
    }
  }

  for (const [id, project] of Object.entries(config.projects)) {
    if (isChatProjectId(id)) continue;
    project.path = resolvePath(baseDir, project.path);
    if (!isAbsolute(project.path)) {
      errors.push(`projects.${id}.path must be absolute (resolved to '${project.path}')`);
      continue;
    }
    if (config.security.allowed_roots.length > 0) {
      const inside = config.security.allowed_roots.some((root) => isPathInside(root, project.path));
      if (!inside) {
        errors.push(
          `projects.${id}.path '${project.path}' is outside security.allowed_roots (${config.security.allowed_roots.join(", ")})`,
        );
      }
    }
    if (checkPaths) {
      const pathError = await verifyDirectory(project.path);
      if (pathError) errors.push(`projects.${id}.path: ${pathError}`);
    }
  }

  if (
    config.opencode.service.version !== null &&
    semver.validRange(config.opencode.service.version) === null
  ) {
    errors.push(
      `opencode.service.version is not a valid semver range: ${config.opencode.service.version}`,
    );
  }

  for (const [qq, user] of Object.entries(config.users)) {
    for (const project of user.projects) {
      if (project !== "*" && !projectIds.has(project)) {
        errors.push(`users.${qq}.projects references unknown project '${project}'`);
      }
    }
  }

  if (config.onebot.access_token === "") {
    warnings.push("onebot.access_token is empty; only use this for local testing");
  }
  if (config.server.internal_token === "") {
    warnings.push("server.internal_token is empty; plugin callback endpoints are disabled");
  }
  if (config.opencode.config_dir !== null && config.opencode.service.mode === "external") {
    warnings.push(
      "opencode.config_dir 已设置但 opencode.service.mode 为 external；外部发现的 OpenCode 服务可能使用默认 profile，建议使用独立端口并配置 mode: off + base_url。",
    );
  }
  if (Object.keys(config.users).length === 0) {
    warnings.push("No users configured. Every QQ message will be ignored until users are added.");
  }

  if (errors.length > 0) {
    throw new ConfigError("semantic", "Configuration failed semantic validation", errors);
  }

  // Verify allowed roots exist once, before the bridge accepts traffic.
  if (checkPaths) {
    for (const root of config.security.allowed_roots) {
      const pathError = await verifyDirectory(root);
      if (pathError) errors.push(`security.allowed_roots: ${pathError}`);
    }
  }
  if (errors.length > 0) {
    throw new ConfigError("semantic", "Configuration failed semantic validation", errors);
  }

  return warnings;
}

function resolvePath(baseDir: string, value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
  return isAbsolute(value) ? resolve(value) : resolve(baseDir, value);
}

export { isPathInside } from "../util/path.js";

async function verifyDirectory(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return `'${path}' is not a directory`;
    return undefined;
  } catch (error) {
    return `'${path}' is not accessible: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function verifyPluginPath(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isDirectory() && !info.isFile()) return `'${path}' is not a file or directory`;
    return undefined;
  } catch (error) {
    return `'${path}' is not accessible: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function projectAgent(config: AppConfig, project: ProjectConfig): string | null {
  return project.agent ?? config.opencode.default_agent;
}
