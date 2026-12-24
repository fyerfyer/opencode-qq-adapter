import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configHome, defaultEnvPath } from "../config/paths.js";
import type { AppConfig } from "../config/schema.js";
import { BRIDGE_UNIT, OPENCODE_UNIT, renderBridgeUnit, renderOpencodeUnit } from "./units.js";

export interface ServicePlanOptions {
  config: AppConfig;
  configPath: string;
  packageRoot?: string;
  nodePath?: string;
  envPath?: string;
  unitDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Override OpenCode executable resolution (tests). */
  opencodePath?: string;
  /** Override the package manager command for rebuild. */
  pnpmCommand?: string;
}

export interface ServicePlan {
  packageRoot: string;
  configPath: string;
  envPath: string;
  nodePath: string;
  entryPath: string;
  opencodePath: string;
  opencodeArgs: string[];
  unitDir: string;
  opencodeUnitPath: string;
  bridgeUnitPath: string;
  opencodeUnit: string;
  bridgeUnit: string;
  warnings: string[];
}

const NODE_MAJOR_MIN = 22;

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
  const nodeMajor = Number(process.versions.node.split(".")[0] ?? 0);
  if (nodeMajor < NODE_MAJOR_MIN) {
    throw new Error(`Node.js >= ${NODE_MAJOR_MIN} is required (found ${process.versions.node})`);
  }
  if (!existsSync(configPath)) {
    throw new Error(`Configuration file not found: ${configPath}`);
  }
  if (!existsSync(entryPath)) {
    throw new Error(
      `Missing built entry ${entryPath}. Run \`pnpm build\` (source checkout) or reinstall the package first.`,
    );
  }
  const command = options.config.opencode.service.command;
  if (command.length === 0) {
    throw new Error("opencode.service.command must not be empty");
  }
  const opencodePath = options.opencodePath ?? resolveExecutable(command[0] ?? "opencode", env);
  if (opencodePath === null) {
    throw new Error(
      `OpenCode executable '${command[0] ?? "opencode"}' not found in PATH. Set opencode.service.command to an absolute path.`,
    );
  }
  const opencodeArgs = command.slice(1);
  if (opencodeArgs.length === 0) opencodeArgs.push("serve", "--service");
  const unitDir = resolve(options.unitDir ?? defaultUnitDir(env));
  const configDir = env.OPENCODE_CONFIG_DIR?.trim();
  const warnings: string[] = [];
  if (!existsSync(envPath)) {
    warnings.push(`Environment file not found (unit uses EnvironmentFile=-): ${envPath}`);
  }
  const opencodeUnit = renderOpencodeUnit({
    packageRoot,
    opencodePath,
    opencodeArgs,
    ...(envPath.length > 0 ? { envFile: envPath } : {}),
    ...(configDir ? { configDir: resolve(configDir) } : {}),
  });
  const bridgeUnit = renderBridgeUnit({
    packageRoot,
    nodePath,
    entryPath,
    configPath,
    ...(envPath.length > 0 ? { envFile: envPath } : {}),
  });
  return {
    packageRoot,
    configPath,
    envPath,
    nodePath,
    entryPath,
    opencodePath,
    opencodeArgs,
    unitDir,
    opencodeUnitPath: join(unitDir, OPENCODE_UNIT),
    bridgeUnitPath: join(unitDir, BRIDGE_UNIT),
    opencodeUnit,
    bridgeUnit,
    warnings,
  };
}

function resolveExecutable(command: string, env: NodeJS.ProcessEnv): string | null {
  if (isAbsolute(command) || command.includes("/")) {
    const absolute = resolve(
      command.startsWith("~/") ? command.replace("~", env.HOME ?? "") : command,
    );
    return isExecutable(absolute) ? absolute : null;
  }
  const pathEntries = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const known = [join(env.HOME ?? "", ".opencode", "bin", command)];
  for (const dir of [...pathEntries, ...known]) {
    const candidate = join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
