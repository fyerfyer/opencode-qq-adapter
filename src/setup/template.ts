import { join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { parseConfigSource } from "../config/loader.js";
import { SetupError } from "./errors.js";

export const DEFAULT_SERVER_PORT = 8787;
export const DEFAULT_ADMIN_URL = `http://127.0.0.1:${DEFAULT_SERVER_PORT}/admin`;
export const DEFAULT_OPENCODE_PORT = 4098;

export interface SetupProject {
  id: string;
  path: string;
  /** Per-project OpenCode agent ID; null/undefined inherits opencode.default_agent. */
  agent?: string | null;
}

/**
 * Generate a complete, safe default config rather than copying the example
 * file. The example intentionally contains placeholders (`10001`, `..`), which
 * are a poor first-run experience because unauthorized messages are ignored.
 */
function envRef(name: string, fallback?: string): string {
  // Keep this as a literal ${NAME} placeholder for the config loader.
  // biome-ignore lint/style/useTemplate: string concatenation avoids treating the placeholder as interpolation
  return "$" + "{" + name + (fallback === undefined ? "" : `:-${fallback}`) + "}";
}

export function generateConfigObject(options: {
  ownerQq: string;
  projects: SetupProject[];
  dataDir: string;
  openCodeConfigDir: string;
  openCodePort?: number;
  defaultAgent?: string | null;
  napcat?: { data_dir: string | null; webui_url: string | null };
}): Record<string, unknown> {
  const openCodePort = options.openCodePort ?? DEFAULT_OPENCODE_PORT;
  const projectPaths = [...new Set(options.projects.map((project) => resolve(project.path)))];
  const allowedRoots = [...new Set([...projectPaths, resolve(options.dataDir)])];
  const projects: Record<string, unknown> = Object.fromEntries(
    options.projects.map((project) => [
      project.id,
      {
        path: resolve(project.path),
        description: project.id,
        agent: project.agent ?? null,
      },
    ]),
  );
  return {
    version: 3,
    server: {
      host: "127.0.0.1",
      port: DEFAULT_SERVER_PORT,
      health_path: "/health",
      internal_token: envRef("QQ_BRIDGE_INTERNAL_TOKEN"),
    },
    onebot: {
      url: envRef("NAPCAT_WS_URL", "ws://127.0.0.1:3001"),
      access_token: envRef("NAPCAT_ACCESS_TOKEN", ""),
      action_timeout_ms: 15000,
      upload_timeout_ms: 600000,
      login_probe_ms: 60000,
      dedupe_ttl_ms: 600000,
      reconnect: { enabled: true, attempts: 1000000, delay_ms: 3000 },
    },
    napcat: options.napcat ?? { data_dir: null, webui_url: null },
    opencode: {
      config_dir: resolve(options.openCodeConfigDir),
      service: {
        mode: "off",
        base_url: `http://127.0.0.1:${openCodePort}`,
        version: ">=2.0.0 <3.0.0",
      },
      default_agent: options.defaultAgent ?? null,
      max_concurrent_runs: 2,
      prompt_timeout_ms: 1800000,
      permission_timeout_ms: 120000,
      event_reconnect_ms: 2000,
      event_reconnect_max_ms: 30000,
      health_cache_ms: 5000,
    },
    security: {
      allowed_roots: allowedRoots,
      require_mention_in_group: true,
      max_prompt_chars: 8000,
      max_images_per_message: 4,
      max_image_bytes: 10485760,
      max_outbound_image_bytes: 20971520,
      max_outbound_file_bytes: 52428800,
      max_queued_prompts: 3,
      rate_limit: { runs_per_hour: 30 },
      budgets: {
        daily_cost_usd_per_user: 5,
        daily_tokens_per_user: 2000000,
        daily_cost_usd_per_project: 20,
      },
    },
    default_project: options.projects[0]?.id ?? null,
    chat: {
      enabled: true,
      path: join(options.dataDir, "chat"),
      agent: null,
    },
    users: {
      [options.ownerQq]: {
        role: "owner",
        projects: ["*"],
        limits: { runs_per_hour: null },
      },
    },
    projects,
    plugins: {},
    notifications: {
      owner_alerts: {
        enabled: true,
        on_startup: false,
        on_run_failure: true,
        on_budget_exceeded: true,
      },
    },
    admin: {
      enabled: true,
      allow_remote: false,
      trust_proxy: false,
      session_hours: 12,
      login_attempts: 5,
    },
    logging: {
      level: "info",
      audit_retention_days: 90,
      run_retention_days: 90,
      approval_retention_days: 30,
      store_prompt_content: false,
      redact: ["NAPCAT_ACCESS_TOKEN", "QQ_BRIDGE_INTERNAL_TOKEN", "OPENCODE_SERVER_PASSWORD"],
    },
    features: { images: true, files: true, metrics: false },
    qq: {
      max_message_chars: 1800,
      max_reply_images: 2,
      strip_markdown: true,
      reply_to_message: true,
      mention_sender_in_group: true,
      progress_ack: false,
      progress_delay_ms: 3000,
      progress_interval_ms: 30000,
    },
    storage: {
      database_path: join(options.dataDir, "opencode-qq.db"),
      inbox_dir: join(options.dataDir, "inbox"),
      plugins_dir: join(options.dataDir, "plugins"),
      inbox_ttl_hours: 24,
    },
  };
}

export function renderEnvFile(options: {
  wsUrl: string;
  accessToken: string;
  bridgeToken: string;
}): string {
  return [
    "# Generated by `opencode-qq setup`. Keep this file mode 0600.",
    `NAPCAT_WS_URL=${envValue(options.wsUrl)}`,
    `NAPCAT_ACCESS_TOKEN=${envValue(options.accessToken)}`,
    `QQ_BRIDGE_INTERNAL_TOKEN=${envValue(options.bridgeToken)}`,
    "",
  ].join("\n");
}

function envValue(value: string): string {
  if (/^[A-Za-z0-9_./:@%+,\-?&=]*$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  throw new SetupError(
    "invalid",
    "A setup value contains both quote types and cannot be written safely to .env.",
  );
}

export function mergeConfigSource(existing: string, generated: Record<string, unknown>): string {
  const document = parseDocument(existing);
  if (document.errors.length > 0) {
    throw new SetupError(
      "invalid",
      `Existing configuration is not valid YAML: ${document.errors.map((error) => error.message).join("; ")}`,
    );
  }
  const current = document.toJS() as Record<string, unknown>;
  mergeConfigValue(document, current, generated, []);
  return document.toString();
}

function mergeConfigValue(
  document: ReturnType<typeof parseDocument>,
  current: Record<string, unknown>,
  generated: Record<string, unknown>,
  path: string[],
): void {
  for (const [key, value] of Object.entries(generated)) {
    const next = [...path, key];
    if (key === "allowed_roots" && Array.isArray(value)) {
      const existing = current[key];
      const roots = Array.isArray(existing) ? existing : [];
      document.setIn(next, [...new Set([...roots, ...value])]);
      continue;
    }
    const existing = current[key];
    if (isRecord(value) && isRecord(existing)) {
      mergeConfigValue(document, existing, value, next);
      continue;
    }
    document.setIn(next, value);
  }
}

export async function validateConfigContent(
  content: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  try {
    const loaded = await parseConfigSource(content, configPath, { checkPaths: true, env });
    return loaded.warnings;
  } catch (error) {
    throw new SetupError(
      "invalid",
      `Generated configuration failed validation: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
