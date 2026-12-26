import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { configHome, defaultEnvPath } from "../config/paths.js";
import type { AppConfig } from "../config/schema.js";
import { BRIDGE_UNIT, renderBridgeUnit } from "./units.js";

export const MIN_NODE_VERSION = "22.11.0";

export interface ServicePlanOptions {
  config: AppConfig;
  configPath: string;
  packageRoot?: string;
  nodePath?: string;
  envPath?: string;
  unitDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ServicePlan {
  packageRoot: string;
  configPath: string;
  configDir: string | null;
  envPath: string;
  healthUrl: string;
  nodePath: string;
  entryPath: string;
  unitDir: string;
  bridgeUnitPath: string;
  bridgeUnit: string;
  warnings: string[];
}

export function bridgeHealthUrl(config: AppConfig): string {
  const rawHost = config.server.host;
  const host =
    rawHost === "0.0.0.0" || rawHost === "::"
      ? "127.0.0.1"
      : rawHost.includes(":") && !rawHost.startsWith("[")
        ? `[${rawHost}]`
        : rawHost;
  return `http://${host}:${config.server.port}${config.server.health_path}`;
}

export function assertSupportedNodeVersion(version: string = process.versions.node): void {
  const parsed = semver.coerce(version);
  if (parsed === null || semver.lt(parsed.version, MIN_NODE_VERSION)) {
    throw new Error(`Node.js >= 22.11 is required (found ${version})`);
  }
}

export function servicePackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

export function defaultUnitDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(configHome(env), "systemd", "user");
}

export function planServiceInstall(options: ServicePlanOptions): ServicePlan {
  const env = options.env ?? process.env;
  const packageRoot = resolve(options.packageRoot ?? servicePackageRoot());
  const configPath = resolve(options.configPath);
  const envPath = resolve(options.envPath ?? defaultEnvPath(configPath, env));
  const nodePath = resolve(options.nodePath ?? process.execPath);
  const entryPath = join(packageRoot, "dist", "main.js");
  if (!isAbsolute(nodePath) || !existsSync(nodePath)) {
    throw new Error(`Node executable not found: ${nodePath}`);
  }
  assertSupportedNodeVersion();
  if (!existsSync(configPath)) {
    throw new Error(`Configuration file not found: ${configPath}`);
  }
  if (!existsSync(entryPath)) {
    throw new Error(
      `Missing built entry ${entryPath}. Run \`pnpm build\` (source checkout) or reinstall the package first.`,
    );
  }
  const unitDir = resolve(options.unitDir ?? defaultUnitDir(env));
  const configuredDir = options.config.opencode.config_dir?.trim();
  const envConfigDir = env.OPENCODE_CONFIG_DIR?.trim();
  const rawConfigDir = configuredDir || envConfigDir;
  const configDir = rawConfigDir ? resolve(rawConfigDir) : null;
  const warnings: string[] = [];
  if (!existsSync(envPath)) {
    warnings.push(`Environment file not found (unit uses EnvironmentFile=-): ${envPath}`);
  }
  const bridgeUnit = renderBridgeUnit({
    packageRoot,
    nodePath,
    entryPath,
    configPath,
    ...(envPath.length > 0 ? { envFile: envPath } : {}),
    ...(configDir !== null ? { configDir } : {}),
  });
  return {
    packageRoot,
    configPath,
    configDir,
    envPath,
    healthUrl: bridgeHealthUrl(options.config),
    nodePath,
    entryPath,
    unitDir,
    bridgeUnitPath: join(unitDir, BRIDGE_UNIT),
    bridgeUnit,
    warnings,
  };
}
