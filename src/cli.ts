#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import semver from "semver";
import { ADMIN_USERNAME } from "./admin/auth.js";
import { generatePassword, hashPassword } from "./admin/password.js";
import { App } from "./app.js";
import { ConfigError, type LoadedConfig, loadConfig } from "./config/loader.js";
import { envFilesForConfig, loadEnvFiles, resolveConfigPath } from "./config/paths.js";
import type { AppConfig } from "./config/schema.js";
import { webuiIndexPath } from "./internal-http/webui-static.js";
import { buildLogger } from "./observability/logger.js";
import { NapCatOneBotAdapter } from "./onebot/napcat.js";
import { OpenCodeAgent } from "./opencode/agent.js";
import type { OneBotLoginInfo } from "./ports/onebot.js";
import { SetupError } from "./setup/errors.js";
import type { NapCatMode } from "./setup/napcat-step.js";
import { formatSetupSummary, runSetup } from "./setup/wizard.js";
import { SqliteStore } from "./store/sqlite.js";
import {
  installService,
  rebuildService,
  restartService,
  serviceDoctor,
  serviceStatusText,
  showLogs,
  uninstallService,
} from "./systemd/commands.js";
import { planServiceInstall } from "./systemd/plan.js";
import { BRIDGE_UNIT } from "./systemd/units.js";
import { VERSION } from "./version.js";

export async function runCli(argv: string[]): Promise<void> {
  const program = new Command();
  program
    .name("opencode-qq")
    .description("Bridge OpenCode to QQ through NapCat / OneBot 11")
    .version(VERSION);

  program
    .command("setup")
    .description("Create a first-run config and optionally start NapCat with Docker")
    .option("-c, --config <path>", "configuration file")
    .option(
      "--data-dir <path>",
      "root data directory (database, plugins, chat, OpenCode profile; also config/.env when --config is omitted)",
    )
    .option(
      "--opencode-config-dir <path>",
      "dedicated OpenCode profile directory (default: <data-dir>/opencode)",
    )
    .option(
      "--opencode-port <port>",
      "port for the dedicated QQ OpenCode service (default: 4098)",
      parsePort,
      4098,
    )
    .option("--owner-qq <qq>", "owner QQ number")
    .option("--project <id=path>", "project, repeatable", collectValue, [] as string[])
    .option(
      "--project-agent <id=agent>",
      "per-project OpenCode agent ID (or 'default'), repeatable",
      collectValue,
      [] as string[],
    )
    .option("--service", "install and start the systemd user bridge service after setup")
    .option("--skip-service", "do not install or start the systemd user bridge service")
    .option("--napcat <mode>", "docker | existing | skip")
    .option(
      "--agent <id>",
      "qq-code (create dedicated agent), default, or an existing OpenCode agent ID",
    )
    .option("--napcat-url <url>", "existing NapCat WebSocket URL")
    .option("--napcat-token <token>", "NapCat access token")
    .option(
      "--admin-password <password>",
      "admin password: set for a new database, reset an existing one (default: prompt or generate)",
    )
    .option("--ws-port <port>", "NapCat WebSocket host port", parsePort, 3001)
    .option("--webui-port <port>", "NapCat WebUI host port", parsePort, 6099)
    .option("--yes", "use defaults and do not prompt", false)
    .option("--force", "back up and overwrite existing config", false)
    .option("--reconfigure", "merge managed sections into an existing config", false)
    .option("--skip-plugin", "do not install the OpenCode image plugin", false)
    .option("--skip-doctor", "skip generated config validation", false)
    .action(async (options: SetupCliOptions) => {
      try {
        if (options.service === true && options.skipService === true) {
          throw new SetupError("invalid", "--service and --skip-service cannot be used together.");
        }
        const projects = parseProjects(options.project);
        const projectAgents = parseProjectAgents(options.projectAgent, projects);
        const service =
          options.service === true ? true : options.skipService === true ? false : undefined;
        const result = await runSetup({
          configPath: options.config,
          dataDir: options.dataDir,
          openCodeConfigDir: options.opencodeConfigDir,
          openCodePort: options.opencodePort,
          ownerQq: options.ownerQq,
          projects,
          ...(Object.keys(projectAgents).length > 0 ? { projectAgents } : {}),
          napcat: parseNapCatMode(options.napcat),
          agent: options.agent,
          napcatUrl: options.napcatUrl,
          napcatToken: options.napcatToken,
          adminPassword: options.adminPassword,
          wsPort: options.wsPort,
          webuiPort: options.webuiPort,
          yes: options.yes,
          force: options.force,
          reconfigure: options.reconfigure,
          skipPlugin: options.skipPlugin,
          skipDoctor: options.skipDoctor,
          ...(service !== undefined ? { service } : {}),
          output: (line) => console.log(line),
        });
        for (const warning of result.warnings) console.warn(`warning: ${warning}`);
        console.log(formatSetupSummary(result).join("\n"));
      } catch (error) {
        if (error instanceof SetupError) {
          console.error(`Setup failed (${error.code}): ${error.message}`);
          process.exitCode = 1;
          return;
        }
        throw error;
      }
    });

  program
    .command("start")
    .description("Start the bridge")
    .option("-c, --config <path>", "configuration file")
    .option("--log-level <level>", "override logging level")
    .option("--allow-missing-paths", "do not fail when project directories are missing", false)
    .action(async (options: { config?: string; logLevel?: string; allowMissingPaths: boolean }) => {
      const configPath = prepareConfig(options.config);
      const loaded = await loadOrReport(configPath, {
        checkPaths: !options.allowMissingPaths,
      });
      if (loaded === null) return;
      const config = loaded.config;
      if (options.logLevel) config.logging.level = normalizeLogLevel(options.logLevel);
      const logger = buildLogger(config);
      for (const warning of loaded.warnings) logger.warn({ warning }, "Configuration warning");
      let app: App;
      try {
        app = new App(config, { logger, configPath: loaded.path });
      } catch (error) {
        logger.fatal({ err: error }, "Bridge initialization failed");
        process.exitCode = 1;
        return;
      }
      let stopping = false;
      const shutdown = async (signal: string) => {
        if (stopping) {
          logger.warn({ signal }, "Shutdown already in progress; forcing exit");
          process.exit(1);
        }
        stopping = true;
        logger.info({ signal }, "Shutting down");
        const force = setTimeout(() => {
          logger.warn({ signal }, "Shutdown timed out; forcing exit");
          process.exit(1);
        }, 15_000);
        try {
          await app.stop();
          clearTimeout(force);
          logger.flush?.();
          process.exit(0);
        } catch (error) {
          clearTimeout(force);
          logger.error({ err: error, signal }, "Shutdown failed");
          process.exit(1);
        }
      };
      process.on("SIGINT", () => void shutdown("SIGINT"));
      process.on("SIGTERM", () => void shutdown("SIGTERM"));
      process.on("SIGHUP", () => {
        if (stopping) return;
        void app.reloadConfig().then((result) => {
          if (!result.ok) logger.error({ error: result.error }, "SIGHUP config reload failed");
        });
      });
      try {
        await app.start();
      } catch (error) {
        logger.fatal({ err: error }, "Bridge failed to start");
        process.exitCode = 1;
        await app.stop();
        process.exit(1);
      }
    });

  const configCommand = program.command("config").description("Configuration utilities");
  configCommand
    .command("validate")
    .description("Validate configuration without starting the bridge")
    .option("-c, --config <path>", "configuration file")
    .option("--skip-paths", "skip project directory existence checks", false)
    .option("--json", "print machine-readable output", false)
    .action(async (options: { config?: string; skipPaths: boolean; json: boolean }) => {
      const configPath = prepareConfig(options.config);
      try {
        const loaded = await loadConfig(configPath, { checkPaths: !options.skipPaths });
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                ok: true,
                path: loaded.path,
                warnings: loaded.warnings,
                projects: Object.keys(loaded.config.projects),
                users: Object.keys(loaded.config.users),
              },
              null,
              2,
            ),
          );
        } else {
          console.log(`OK: ${loaded.path}`);
          console.log(`projects: ${Object.keys(loaded.config.projects).join(", ") || "(none)"}`);
          console.log(`users: ${Object.keys(loaded.config.users).join(", ") || "(none)"}`);
          for (const warning of loaded.warnings) console.log(`warning: ${warning}`);
        }
      } catch (error) {
        reportConfigError(error, options.json);
      }
    });

  program
    .command("doctor")
    .description("Check configuration, database, OneBot and OpenCode connectivity")
    .option("-c, --config <path>", "configuration file")
    .action(async (options: { config?: string }) => {
      const configPath = prepareConfig(options.config);
      await doctor(configPath);
    });

  const adminCommand = program.command("admin").description("Admin WebUI utilities");
  adminCommand
    .command("reset-password")
    .description("Generate a new admin password and revoke existing sessions")
    .option("-c, --config <path>", "configuration file")
    .action(async (options: { config?: string }) => {
      const configPath = prepareConfig(options.config);
      const loaded = await loadOrReport(configPath, { checkPaths: false });
      if (loaded === null) return;
      const store = new SqliteStore(loaded.config.storage.database_path);
      try {
        const now = Date.now();
        const password = generatePassword();
        const passwordHash = await hashPassword(password);
        const existing = store.admin.getUser(ADMIN_USERNAME);
        if (existing === null) {
          store.admin.createUser({
            username: ADMIN_USERNAME,
            passwordHash,
            mustChangePassword: true,
            createdAt: now,
            updatedAt: now,
          });
        } else {
          store.admin.updatePassword(ADMIN_USERNAME, passwordHash, true, now);
        }
        store.admin.deleteSessions();
        console.log(`Admin password reset for ${ADMIN_USERNAME}:`);
        console.log(`  ${password}`);
        console.log("保存后请立即登录 /admin 修改密码。旧会话已全部失效。");
      } finally {
        store.close();
      }
    });

  const serviceCommand = program
    .command("service")
    .description("Manage the bridge systemd user service (opencode-qq.service)");
  serviceCommand
    .command("install")
    .description("Write/enable the bridge systemd user unit and start it")
    .option("-c, --config <path>", "configuration file")
    .option("--unit-dir <path>", "systemd user unit directory")
    .option("--no-start", "write and enable the unit without starting it")
    .option("--no-linger", "skip loginctl enable-linger")
    .action(
      async (options: { config?: string; unitDir?: string; start?: boolean; linger?: boolean }) => {
        const configPath = prepareConfig(options.config);
        const loaded = await loadOrReport(configPath, { checkPaths: false });
        if (loaded === null) return;
        let plan: ReturnType<typeof planServiceInstall>;
        try {
          plan = planServiceInstall({
            config: loaded.config,
            configPath,
            ...(options.unitDir !== undefined ? { unitDir: options.unitDir } : {}),
          });
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exitCode = 1;
          return;
        }
        try {
          const result = await installService({
            plan,
            ...(options.start !== undefined ? { start: options.start } : {}),
            ...(options.linger === false ? { enableLinger: false } : {}),
          });
          console.log(`Installed ${plan.bridgeUnitPath}`);
          console.log(`Node: ${plan.nodePath}`);
          console.log(`Health: ${plan.healthUrl}`);
          if (plan.configDir !== null) console.log(`OpenCode config dir: ${plan.configDir}`);
          console.log(
            `Linger: ${result.lingerEnabled ? "enabled" : "not enabled (check warning)"}`,
          );
          for (const backup of result.backups) console.log(`Backup: ${backup}`);
          for (const warning of result.warnings) console.warn(`warning: ${warning}`);
          console.log("Next: opencode-qq service status");
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          printServiceJournalTail();
          process.exitCode = 1;
        }
      },
    );
  serviceCommand
    .command("uninstall")
    .description("Stop/disable and remove the bridge systemd user unit (keeps config and data)")
    .option("--unit-dir <path>", "systemd user unit directory")
    .action(async (options: { unitDir?: string }) => {
      try {
        const result = await uninstallService({
          ...(options.unitDir !== undefined ? { unitDir: options.unitDir } : {}),
        });
        console.log(
          result.removed
            ? `Removed ${result.unitPath}`
            : `No unit file found at ${result.unitPath}`,
        );
        console.log("Configuration and data were kept.");
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
  serviceCommand
    .command("status")
    .description("Show bridge systemd user service status")
    .action(async () => {
      try {
        const result = await serviceStatusText();
        console.log(result.text);
        if (!result.active) process.exitCode = 1;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
  serviceCommand
    .command("logs")
    .description("Show logs from the bridge user service")
    .option("-n, --lines <lines>", "number of lines", "100")
    .option("-f, --follow", "follow log output", false)
    .action(async (options: { lines: string; follow: boolean }) => {
      try {
        const lines = Number(options.lines);
        if (!Number.isInteger(lines) || lines < 1) {
          throw new Error("--lines must be a positive integer");
        }
        const result = await showLogs({ lines, follow: options.follow });
        if (result.stdout.length > 0) process.stdout.write(result.stdout);
        if (result.stderr.length > 0) process.stderr.write(result.stderr);
        if (result.exitCode !== 0) process.exitCode = 1;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
  serviceCommand
    .command("restart")
    .description("Restart the bridge service")
    .action(async () => {
      try {
        await restartService();
        console.log(`Restarted ${BRIDGE_UNIT}`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
  serviceCommand
    .command("rebuild")
    .description("Rebuild the source checkout and restart the bridge service")
    .option("--skip-restart", "build only, do not restart the service", false)
    .action(async (options: { skipRestart: boolean }) => {
      try {
        const result = await rebuildService({ restart: !options.skipRestart });
        console.log(result.restarted ? "Build complete; bridge restarted." : "Build complete.");
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
  serviceCommand
    .command("doctor")
    .description("Check service units, build artifacts, activity and /health")
    .option("-c, --config <path>", "configuration file")
    .option("--unit-dir <path>", "systemd user unit directory")
    .action(async (options: { config?: string; unitDir?: string }) => {
      const configPath = prepareConfig(options.config);
      const loaded = await loadOrReport(configPath, { checkPaths: false });
      if (loaded === null) return;
      let plan: ReturnType<typeof planServiceInstall> | undefined;
      try {
        plan = planServiceInstall({
          config: loaded.config,
          configPath,
          ...(options.unitDir !== undefined ? { unitDir: options.unitDir } : {}),
        });
      } catch (error) {
        console.warn(`warning: ${error instanceof Error ? error.message : String(error)}`);
      }
      const result = await serviceDoctor({
        configPath,
        ...(plan !== undefined ? { plan } : {}),
      });
      for (const check of result.checks) {
        console.log(`${check.ok ? "✓" : "✗"} ${check.label}: ${check.detail}`);
      }
      if (!result.ok) process.exitCode = 1;
    });

  await program.parseAsync(argv);
}

interface SetupCliOptions {
  config?: string;
  dataDir?: string;
  opencodeConfigDir?: string;
  opencodePort: number;
  ownerQq?: string;
  project: string[];
  projectAgent: string[];
  service?: boolean;
  skipService?: boolean;
  napcat?: string;
  agent?: string;
  napcatUrl?: string;
  napcatToken?: string;
  adminPassword?: string;
  wsPort: number;
  webuiPort: number;
  yes: boolean;
  force: boolean;
  reconfigure: boolean;
  skipPlugin: boolean;
  skipDoctor: boolean;
}

function collectValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseProjectAgents(
  values: string[],
  projects: Array<{ id: string; path: string }> | undefined,
): Record<string, string> {
  if (values.length === 0) return {};
  const projectIds = new Set((projects ?? []).map((project) => project.id));
  const result: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf("=");
    if (separator <= 0 || separator === value.length - 1) {
      throw new SetupError(
        "invalid",
        `Invalid --project-agent '${value}'; expected <project-id>=<agent-id> or <project-id>=default.`,
      );
    }
    const projectId = value.slice(0, separator).trim();
    const rawAgent = value.slice(separator + 1).trim();
    if (!projectIds.has(projectId)) {
      throw new SetupError(
        "invalid",
        `--project-agent references unknown project '${projectId}'; pass it with --project <id=path>.`,
      );
    }
    if (rawAgent.length === 0) {
      throw new SetupError("invalid", `--project-agent '${value}' has an empty agent ID.`);
    }
    result[projectId] = rawAgent;
  }
  return result;
}

function parseProjects(values: string[]): Array<{ id: string; path: string }> | undefined {
  if (values.length === 0) return undefined;
  return values.map((value) => {
    const separator = value.indexOf("=");
    if (separator > 0) {
      return { id: value.slice(0, separator), path: value.slice(separator + 1) };
    }
    const path = resolve(value);
    const id = path.split(/[\\/]/).filter(Boolean).pop() ?? "main";
    return { id, path };
  });
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${value}`);
  }
  return port;
}

function parseNapCatMode(value: string | undefined): NapCatMode | undefined {
  if (value === undefined) return undefined;
  if (value === "docker" || value === "existing" || value === "skip") return value;
  throw new Error(`Invalid --napcat mode '${value}'; expected docker, existing, or skip`);
}

function prepareConfig(explicit?: string): string {
  const configPath = resolveConfigPath(explicit);
  loadEnvFiles(envFilesForConfig(configPath));
  return configPath;
}

async function loadOrReport(
  path: string,
  options: { checkPaths: boolean },
): Promise<LoadedConfig | null> {
  try {
    return await loadConfig(path, options);
  } catch (error) {
    reportConfigError(error, false);
    return null;
  }
}

function reportConfigError(error: unknown, json: boolean): void {
  process.exitCode = 1;
  if (error instanceof ConfigError) {
    if (json) {
      console.error(
        JSON.stringify(
          { ok: false, code: error.code, message: error.message, details: error.details },
          null,
          2,
        ),
      );
      return;
    }
    console.error(`Configuration error (${error.code}): ${error.message}`);
    for (const detail of error.details) console.error(`  - ${detail}`);
    return;
  }
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
}

function normalizeLogLevel(value: string): AppConfig["logging"]["level"] {
  const allowed = ["trace", "debug", "info", "warn", "error", "fatal", "silent"] as const;
  if ((allowed as readonly string[]).includes(value)) {
    return value as AppConfig["logging"]["level"];
  }
  throw new Error(`Invalid log level '${value}'. Expected one of: ${allowed.join(", ")}`);
}

async function doctor(configPath: string): Promise<void> {
  const configLoad = await loadConfig(configPath, { checkPaths: true }).then(
    (loaded) => ({ ok: true as const, loaded }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (!configLoad.ok) {
    reportConfigError(configLoad.error, false);
    return;
  }
  const { config, warnings } = configLoad.loaded;
  let failed = false;
  const report = (ok: boolean, label: string, detail = ""): void => {
    if (!ok) failed = true;
    console.log(`${ok ? "✓" : "✗"} ${label}${detail ? `: ${detail}` : ""}`);
  };

  console.log(`OpenCode QQ Adapter v${VERSION}`);
  console.log(`config: ${resolve(configPath)}`);
  report(true, "configuration", `${Object.keys(config.projects).length} project(s)`);
  for (const warning of warnings) console.log(`  warning: ${warning}`);

  if (!config.admin.enabled) {
    report(true, "admin WebUI", "disabled");
  } else if (existsSync(webuiIndexPath())) {
    report(true, "admin WebUI", `${webuiIndexPath()} (first start creates the admin account)`);
  } else {
    report(false, "admin WebUI", "static assets missing; run `pnpm build:webui`");
  }

  for (const [id, project] of Object.entries(config.projects)) {
    report(true, `project ${id}`, `${project.path}${project.hidden ? " (internal)" : ""}`);
  }

  try {
    const store = new SqliteStore(config.storage.database_path);
    try {
      report(store.ping(), "database", config.storage.database_path);
      const adminUser = store.admin.getUser(ADMIN_USERNAME);
      report(
        true,
        "admin account",
        adminUser === null
          ? config.admin.enabled
            ? "will be created on first start"
            : "admin disabled"
          : "configured",
      );
    } finally {
      store.close();
    }
  } catch (error) {
    report(false, "database", error instanceof Error ? error.message : String(error));
  }

  const logger = buildLogger({ ...config, logging: { ...config.logging, level: "silent" } });
  const agent = new OpenCodeAgent(config.opencode, logger);
  try {
    const health = await agent.health(true);
    report(
      health.healthy,
      "OpenCode",
      health.healthy
        ? `${health.version ?? "unknown"} at ${health.url ?? "discovered service"}`
        : (health.error ?? "unavailable"),
    );
    if (health.healthy && health.version !== null && config.opencode.service.version !== null) {
      report(
        semver.satisfies(health.version, config.opencode.service.version),
        "OpenCode version",
        `${health.version} (requires ${config.opencode.service.version})`,
      );
    }
  } finally {
    await agent.stop();
  }

  const onebot = new NapCatOneBotAdapter(config.onebot, logger);
  await onebot.start();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !onebot.status().connected) {
    await delay(100);
  }
  const onebotStatus = onebot.status();
  if (!onebotStatus.connected) {
    report(false, "OneBot forward", onebotStatus.lastError ?? "not connected");
  } else {
    let login: OneBotLoginInfo | null = null;
    let loginError: string | null = null;
    try {
      login = (await onebot.getLoginInfo?.()) ?? null;
    } catch (error) {
      loginError = errorMessage(error);
    }
    const status = onebot.status();
    report(
      true,
      "OneBot forward",
      `connected${login ? ` as ${login.nickname} (${login.userId})` : ""}`,
    );
    const offline = status.online === false || login?.online === false;
    const failedLogin =
      offline || status.loginOk === false || loginError !== null || login === null;
    if (failedLogin) {
      const reasons: string[] = [];
      if (offline) reasons.push("QQ account is offline (get_status().online=false)");
      if (loginError !== null) reasons.push(loginError);
      else if (login === null) reasons.push("login info unavailable");
      if (!offline && loginError === null && status.loginOk === false) {
        reasons.push("loginOk=false");
      }
      report(false, "OneBot QQ login", `offline / ${reasons.join("; ")}`);
    }
  }
  await onebot.stop();

  process.exitCode = failed ? 1 : 0;
}

function printServiceJournalTail(): void {
  const result = spawnSync("journalctl", ["--user", "-u", BRIDGE_UNIT, "-n", "30", "--no-pager"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) return;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (output.length === 0) return;
  console.error(`--- journalctl --user -u ${BRIDGE_UNIT} -n 30 --no-pager ---`);
  console.error(output);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}
