import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import semver from "semver";
import { stringify as stringifyYaml } from "yaml";
import { loadConfig } from "../config/loader.js";
import { defaultDataDir, parseEnvFile, resolveConfigPath } from "../config/paths.js";
import type { AppConfig } from "../config/schema.js";
import { installService } from "../systemd/commands.js";
import { planServiceInstall } from "../systemd/plan.js";
import {
  backupFile,
  ensureDirectory,
  readTextIfExists,
  writePrivateFile,
  writePublicFile,
} from "../util/files.js";
import { randomToken } from "../util/token.js";
import { type AdminPasswordAction, resolveAdminPassword } from "./admin-password.js";
import { resolveAgent, resolveProjectAgents } from "./agents-step.js";
import { SetupError } from "./errors.js";
import { defaultRunner } from "./napcat-docker.js";
import { resolveNapcatMode } from "./napcat-step.js";
import { resolveOpenCodeProfileDir } from "./opencode-profile.js";
import { installOpenCodePlugin } from "./plugin.js";
import { createPrompt, type Prompt } from "./prompt.js";
import {
  DEFAULT_ADMIN_URL,
  DEFAULT_OPENCODE_PORT,
  DEFAULT_SERVER_PORT,
  generateConfigObject,
  mergeConfigSource,
  renderEnvFile,
  type SetupProject,
  validateConfigContent,
} from "./template.js";
import type { SetupOptions, SetupResult } from "./types.js";
import { isNumericQq, sanitizeProjectId } from "./validation.js";

export { resolveAgent } from "./agents-step.js";
export { formatSetupSummary } from "./summary.js";
export type { SetupOptions, SetupResult } from "./types.js";

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? process.cwd());
  const dataDir = resolve(options.dataDir ?? defaultDataDir(env));
  const configPath = resolve(
    options.configPath ??
      (options.dataDir !== undefined
        ? join(dataDir, "config.yaml")
        : resolveConfigPath(undefined, env, cwd)),
  );
  const envPath = join(dirname(configPath), ".env");
  const existingEnvSource = readTextIfExists(envPath) ?? "";
  const existingEnv = existingEnvSource.length > 0 ? parseEnvFile(existingEnvSource) : {};
  const output = options.output ?? ((line: string) => console.log(line));
  const warnings: string[] = [];
  const ownsPrompt = options.prompt === undefined;
  const interactive =
    options.prompt !== undefined || (options.yes !== true && Boolean(process.stdin.isTTY));
  const prompt = options.prompt ?? (interactive ? createPrompt() : null);

  try {
    output("");
    output("OpenCode QQ Adapter setup");
    output("==========================");
    output("");
    output(`Config file: ${configPath}`);
    output(`Data directory: ${dataDir}`);
    output("");

    let force = options.force === true;
    let reconfigure = options.reconfigure === true;
    const configExists = existsSync(configPath);
    const existingConfigSource = configExists ? readTextIfExists(configPath) : null;
    if (configExists && !force && !reconfigure) {
      if (prompt === null) {
        throw new SetupError(
          "exists",
          `Configuration already exists: ${configPath}\nUse --reconfigure to merge managed sections, or --force to back it up and regenerate.`,
        );
      }
      output(`Existing config found: ${configPath}`);
      const action = await prompt.select(
        "Existing configuration:",
        [
          { value: "merge", label: "Merge managed sections (keep comments and custom projects)" },
          { value: "force", label: "Back up and regenerate the whole config" },
          { value: "cancel", label: "Cancel" },
        ],
        0,
      );
      if (action === "cancel") {
        throw new SetupError(
          "cancelled",
          "Setup cancelled. The existing configuration was left unchanged.",
        );
      }
      if (action === "force") force = true;
      if (action === "merge") reconfigure = true;
    }

    output("[1/9] Checking runtime...");
    if (!semver.satisfies(process.versions.node, ">=22.11.0")) {
      throw new SetupError(
        "unsupported",
        `Node.js 22.11+ is required; current version is ${process.versions.node}.`,
      );
    }
    output(`      Node.js ${process.versions.node}`);
    try {
      const result = await (options.runner ?? defaultRunner).run("opencode", ["--version"], {
        timeoutMs: 5000,
      });
      output(`      OpenCode ${result.stdout.trim() || "detected"}`);
    } catch {
      warnings.push("OpenCode CLI was not found on PATH. Install it before starting the bridge.");
    }
    const sqliteError = await checkSqliteBinding();
    if (sqliteError === null) {
      output("      SQLite: OK");
    } else {
      output("      SQLite: missing native binding (see warning below)");
      warnings.push(sqliteError);
    }
    output("");

    output("[2/9] Owner and projects...");
    const ownerQq = options.ownerQq ?? (await askOwnerQq(prompt, options.yes === true));
    if (!isNumericQq(ownerQq)) {
      throw new SetupError("invalid", `Owner QQ must be a numeric QQ number, got: ${ownerQq}`);
    }
    output(`      Owner QQ: ${ownerQq}`);
    let projects = await resolveProjects(prompt, options, cwd, output);
    for (const project of projects) {
      output(`      Project ${project.id}: ${project.path}`);
    }
    output("");

    output("[3/9] Configuring NapCat...");
    const napcat = await resolveNapcatMode(
      prompt,
      options,
      dataDir,
      configPath,
      output,
      force,
      existingEnv.NAPCAT_ACCESS_TOKEN ?? "",
      existingEnv.NAPCAT_WS_URL ?? "",
    );
    const accessToken = napcat.accessToken;
    const bridgeToken = randomToken(24);
    const wsUrl = napcat.wsUrl;
    output(`      NapCat mode: ${napcat.mode}`);
    output(`      WebSocket:   ${wsUrl}`);
    warnings.push(...napcat.warnings);
    output("");

    output("[4/9] Configuring OpenCode agent...");
    const openCodeConfigDir = await resolveOpenCodeProfileDir({
      prompt,
      options,
      env,
      dataDir,
      configPath,
      reconfigure,
      configExists,
      existingConfigSource,
    });
    ensureDirectory(openCodeConfigDir);
    const openCodePort = options.openCodePort ?? DEFAULT_OPENCODE_PORT;
    const openCodeUrl = `http://127.0.0.1:${openCodePort}`;
    output(`      OpenCode profile: ${openCodeConfigDir}`);
    const agent = await resolveAgent(prompt, options, openCodeConfigDir, output);
    warnings.push(...agent.warnings);
    output(`      Agent: ${agent.id ?? "OpenCode default"}${agent.path ? ` (${agent.path})` : ""}`);
    const projectResolution = await resolveProjectAgents({
      prompt,
      projects,
      options,
      globalAgent: agent.id,
      openCodeConfigDir,
      force,
      output,
    });
    projects = projectResolution.projects;
    warnings.push(...projectResolution.warnings);
    output("");

    output("[5/9] Writing bridge config...");
    if (force || reconfigure) {
      const configBackup = backupFile(configPath);
      if (configBackup !== null) warnings.push(`Backed up previous config to ${configBackup}`);
      const envBackup = backupFile(join(dirname(configPath), ".env"));
      if (envBackup !== null) warnings.push(`Backed up previous env file to ${envBackup}`);
    }

    ensureDirectory(dirname(configPath));
    ensureDirectory(dataDir);
    const databasePath = join(dataDir, "opencode-qq.db");
    const databaseExists = existsSync(databasePath);
    const effectiveAccessToken = accessToken;
    const effectiveBridgeToken =
      reconfigure && existingEnv.QQ_BRIDGE_INTERNAL_TOKEN
        ? existingEnv.QQ_BRIDGE_INTERNAL_TOKEN
        : bridgeToken;
    const generated = generateConfigObject({
      ownerQq,
      projects,
      dataDir,
      openCodeConfigDir,
      openCodePort,
      defaultAgent: agent.id,
      napcat:
        napcat.mode === "docker"
          ? {
              data_dir: join(dataDir, "napcat"),
              webui_url: `http://127.0.0.1:${options.webuiPort ?? 6099}`,
            }
          : { data_dir: null, webui_url: null },
    });
    const configContent =
      reconfigure && configExists
        ? mergeConfigSource(readTextIfExists(configPath) ?? "", generated)
        : `${[
            "# Generated by `opencode-qq setup`.",
            "# Secrets live in .env next to this file; never commit it.",
            "",
          ].join("\n")}${stringifyYaml(generated)}`;
    const validationEnv = {
      ...env,
      NAPCAT_WS_URL: wsUrl,
      NAPCAT_ACCESS_TOKEN: effectiveAccessToken,
      QQ_BRIDGE_INTERNAL_TOKEN: effectiveBridgeToken,
    };
    if (options.skipDoctor !== true) {
      await validateConfigContent(configContent, configPath, validationEnv);
    }
    const admin = await resolveAdminPassword({
      databasePath,
      databaseExists,
      ...(options.adminPassword !== undefined ? { initialPassword: options.adminPassword } : {}),
      prompt,
      output,
    });
    output(`      Admin password: ${describeAdminPassword(admin.action)}`);
    if (admin.action === "unchanged") {
      output(`      Reset: opencode-qq admin reset-password --config ${configPath}`);
    }
    const envContent = renderEnvFile({
      wsUrl,
      accessToken: effectiveAccessToken,
      bridgeToken: effectiveBridgeToken,
    });
    writePublicFile(configPath, configContent);
    writePrivateFile(envPath, envContent);
    output(`      ${configPath}`);
    output(`      ${envPath} (mode 0600)`);
    output("");

    output("[6/9] Installing OpenCode plugin...");
    let pluginPath: string | null = null;
    let bridgeConfigPath: string | null = null;
    if (options.skipPlugin !== true) {
      try {
        const installed = installOpenCodePlugin({
          openCodeConfigDir,
          bridgeUrl: `http://127.0.0.1:${DEFAULT_SERVER_PORT}`,
          token: effectiveBridgeToken,
          force,
        });
        pluginPath = installed.pluginPath;
        bridgeConfigPath = installed.bridgeConfigPath;
        warnings.push(...installed.warnings);
        output(`      ${installed.pluginPath}`);
        output(`      ${installed.bridgeConfigPath} (mode 0600)`);
      } catch (error) {
        warnings.push(
          `OpenCode plugin was not installed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      output("      skipped (--skip-plugin)");
    }
    output("");

    output("[7/9] Validating configuration...");
    if (options.skipDoctor !== true) {
      const validation = await validateGeneratedConfig(configPath, {
        ...env,
        NAPCAT_WS_URL: wsUrl,
        NAPCAT_ACCESS_TOKEN: effectiveAccessToken,
        QQ_BRIDGE_INTERNAL_TOKEN: effectiveBridgeToken,
      });
      warnings.push(...validation);
      output("      OK");
    } else {
      output("      skipped (--skip-doctor)");
    }
    output("");

    output("[8/9] Configuring systemd user service...");
    let serviceDecision = options.service;
    if (serviceDecision === undefined) {
      serviceDecision =
        prompt !== null
          ? await prompt.confirm(
              "Install and start the systemd user service (opencode-qq.service)?",
              true,
            )
          : false;
    }
    let serviceInstalled = false;
    let serviceUnitPath: string | null = null;
    if (serviceDecision) {
      try {
        const loaded = await loadConfig(configPath, { checkPaths: true, env: validationEnv });
        const installed = await (options.serviceInstaller ?? defaultServiceInstaller)({
          configPath,
          config: loaded.config,
          env: validationEnv,
          ...(options.unitDir !== undefined ? { unitDir: options.unitDir } : {}),
        });
        serviceInstalled = true;
        serviceUnitPath = installed.unitPath;
        warnings.push(...installed.warnings);
        output(`      Installed and started ${installed.unitPath}`);
        for (const warning of installed.warnings) output(`      warning: ${warning}`);
      } catch (error) {
        const message = `systemd user service was not installed: ${error instanceof Error ? error.message : String(error)}`;
        warnings.push(message);
        output(`      ${message}`);
      }
    } else {
      output("      skipped (use --service or opencode-qq service install)");
    }
    output("");
    output("[9/9] Setup complete.");

    return {
      configPath,
      envPath,
      dataDir,
      openCodeConfigDir,
      openCodeUrl,
      ownerQq,
      projects,
      agentId: agent.id,
      agentPath: agent.path,
      napcatMode: napcat.mode,
      napcatStarted: napcat.started,
      napcatUrl: wsUrl,
      napcatAccessToken: effectiveAccessToken,
      webuiUrl: napcat.webuiUrl,
      webuiToken: napcat.webuiToken,
      adminUrl: DEFAULT_ADMIN_URL,
      adminPassword: admin.password,
      pluginPath,
      bridgeConfigPath,
      serviceInstalled,
      serviceUnitPath,
      warnings,
    };
  } finally {
    if (ownsPrompt) prompt?.close();
  }
}

async function defaultServiceInstaller(input: {
  configPath: string;
  config: AppConfig;
  env: NodeJS.ProcessEnv;
  unitDir?: string;
}): Promise<{ unitPath: string; warnings: string[] }> {
  const plan = planServiceInstall({
    config: input.config,
    configPath: input.configPath,
    env: input.env,
    ...(input.unitDir !== undefined ? { unitDir: input.unitDir } : {}),
  });
  const result = await installService({ plan });
  return { unitPath: plan.bridgeUnitPath, warnings: result.warnings };
}

function describeAdminPassword(action: AdminPasswordAction): string {
  switch (action) {
    case "generated":
      return "generated (shown below)";
    case "provided":
      return "set (shown below)";
    case "updated":
      return "updated (shown below)";
    case "unchanged":
      return "unchanged (existing account; reset if forgotten)";
  }
}

async function askOwnerQq(prompt: Prompt | null, yes: boolean): Promise<string> {
  if (prompt !== null) {
    return prompt.ask("Owner QQ number");
  }
  if (yes) {
    throw new SetupError("invalid", "Missing --owner-qq (required with --yes).");
  }
  throw new SetupError("invalid", "Missing owner QQ; pass --owner-qq <qq>.");
}

async function resolveProjects(
  prompt: Prompt | null,
  options: SetupOptions,
  cwd: string,
  output: (line: string) => void,
): Promise<SetupProject[]> {
  if (options.projects !== undefined && options.projects.length > 0) {
    const prepared: SetupProject[] = [];
    for (const project of options.projects) {
      const path = resolve(project.path);
      await ensureProjectDirectory(path, null, output);
      prepared.push({
        id: project.id,
        path,
        ...(project.agent !== undefined ? { agent: project.agent } : {}),
      });
    }
    return validateProjects(prepared);
  }
  if (prompt === null) {
    const path = cwd;
    await ensureProjectDirectory(path, null, output);
    return validateProjects([{ id: sanitizeProjectId(basename(path)), path }]);
  }

  const projects: SetupProject[] = [];
  for (;;) {
    const path = resolve(await prompt.ask("Project directory", projects.length === 0 ? cwd : ""));
    if (!(await ensureProjectDirectory(path, prompt, output))) continue;
    const id = sanitizeProjectId(await prompt.ask("Project ID", sanitizeProjectId(basename(path))));
    projects.push({ id, path });
    if (!(await prompt.confirm("Add another project?", false))) break;
    if (projects.length >= 10) break;
  }
  return validateProjects(projects);
}

/**
 * Setup is an onboarding command, so an empty project directory is normal.
 * Create it after confirmation in interactive mode, and automatically in
 * `--yes` / `--project` mode.
 */
async function ensureProjectDirectory(
  path: string,
  prompt: Prompt | null,
  output: (line: string) => void,
): Promise<boolean> {
  try {
    const stat = statSync(path);
    if (!stat.isDirectory()) {
      throw new SetupError("invalid", `Project path is not a directory: ${path}`);
    }
    return true;
  } catch (error) {
    if (error instanceof SetupError) throw error;
    const code =
      error !== null && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code !== "ENOENT") {
      throw new SetupError(
        "invalid",
        `Unable to access project directory: ${path} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  if (prompt !== null) {
    const create = await prompt.confirm(
      `Project directory does not exist: ${path}\nCreate it?`,
      true,
    );
    if (!create) return false;
  }
  mkdirSync(path, { recursive: true });
  output(`      Created directory: ${path}`);
  return true;
}

function validateProjects(projects: SetupProject[]): SetupProject[] {
  const seen = new Set<string>();
  return projects.map((project) => {
    const path = resolve(project.path);
    const id = sanitizeProjectId(project.id);
    if (seen.has(id)) throw new SetupError("invalid", `Duplicate project ID: ${id}`);
    seen.add(id);
    try {
      if (!statSync(path).isDirectory()) {
        throw new SetupError("invalid", `Project path is not a directory: ${path}`);
      }
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw new SetupError("invalid", `Project directory does not exist: ${path}`);
    }
    return {
      id,
      path,
      ...(project.agent !== undefined ? { agent: project.agent } : {}),
    };
  });
}

async function checkSqliteBinding(): Promise<string | null> {
  try {
    const module = await import("better-sqlite3");
    const database = new module.default(":memory:");
    database.close();
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("Could not locate the bindings file") ||
      message.includes("better_sqlite3.node")
    ) {
      return [
        "SQLite native binding is missing. Fix it before starting the bridge:",
        "  npm cache clean --force",
        "  npm install -g opencode-qq-adapter",
        "If it still fails, install build tools and run: npm rebuild better-sqlite3 --build-from-source",
      ].join("\n");
    }
    return `SQLite check failed: ${message}`;
  }
}

async function validateGeneratedConfig(
  configPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  try {
    const loaded = await loadConfig(configPath, { checkPaths: true, env });
    return loaded.warnings;
  } catch (error) {
    throw new SetupError(
      "invalid",
      `Generated configuration failed validation: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
