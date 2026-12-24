import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { backupFile, writePublicFile } from "../util/files.js";
import { defaultUnitDir, type ServicePlan, servicePackageRoot } from "./plan.js";
import { BRIDGE_UNIT, OPENCODE_UNIT } from "./units.js";

export interface ServiceCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ServiceExecOptions {
  cwd?: string;
  inherit?: boolean;
  allowFailure?: boolean;
}

export interface ServiceExecutor {
  run(command: string, args: string[], options?: ServiceExecOptions): Promise<ServiceCommandResult>;
}

export interface ServiceInstallResult {
  plan: ServicePlan;
  backups: string[];
  lingerEnabled: boolean;
  warnings: string[];
}

export interface DoctorCheck {
  id: string;
  ok: boolean;
  label: string;
  detail: string;
}

export interface ServiceDoctorResult {
  ok: boolean;
  checks: DoctorCheck[];
}

const DEFAULT_LINES = 100;

export function createDefaultExecutor(): ServiceExecutor {
  return {
    run: (command, args, options = {}) =>
      new Promise((resolvePromise, reject) => {
        const child = spawn(command, args, {
          cwd: options.cwd,
          env: process.env,
          stdio: options.inherit === true ? "inherit" : ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        if (options.inherit !== true) {
          child.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
        }
        child.once("error", reject);
        child.once("close", (code) => {
          const result = { exitCode: code ?? 1, stdout, stderr };
          if (result.exitCode !== 0 && options.allowFailure !== true) {
            const detail = stderr.trim() || stdout.trim();
            reject(
              new Error(
                `${command} ${args.join(" ")} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`,
              ),
            );
            return;
          }
          resolvePromise(result);
        });
      }),
  };
}

export async function installService(options: {
  plan: ServicePlan;
  executor?: ServiceExecutor;
  enableLinger?: boolean;
  start?: boolean;
}): Promise<ServiceInstallResult> {
  const executor = options.executor ?? createDefaultExecutor();
  const plan = options.plan;
  mkdirSync(plan.unitDir, { recursive: true, mode: 0o755 });
  const backups: string[] = [];
  for (const [path, content] of [
    [plan.opencodeUnitPath, plan.opencodeUnit],
    [plan.bridgeUnitPath, plan.bridgeUnit],
  ] as const) {
    if (existsSync(path)) {
      const existing = await readText(path);
      if (existing !== content) {
        const backup = backupFile(path);
        if (backup !== null) backups.push(backup);
      }
    }
    writePublicFile(path, content);
  }
  await executor.run("systemctl", ["--user", "daemon-reload"]);
  await executor.run("systemctl", [
    "--user",
    "enable",
    ...(options.start === false ? [] : ["--now"]),
    OPENCODE_UNIT,
    BRIDGE_UNIT,
  ]);
  if (options.start !== false) {
    await executor.run("systemctl", ["--user", "restart", BRIDGE_UNIT]);
  }
  let lingerEnabled = false;
  const warnings = [...plan.warnings];
  if (options.enableLinger !== false) {
    const user = process.env.USER ?? safeUserName();
    const linger = await executor
      .run("loginctl", ["enable-linger", user], { allowFailure: true })
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    lingerEnabled = linger.exitCode === 0;
    if (!lingerEnabled) {
      warnings.push(
        `loginctl enable-linger ${user} failed; user services may stop at logout. Run it manually if needed.`,
      );
    }
  }
  return { plan, backups, lingerEnabled, warnings };
}

export async function restartService(options: {
  executor?: ServiceExecutor;
  includeOpenCode?: boolean;
}): Promise<void> {
  const executor = options.executor ?? createDefaultExecutor();
  const units = options.includeOpenCode === true ? [OPENCODE_UNIT, BRIDGE_UNIT] : [BRIDGE_UNIT];
  await executor.run("systemctl", ["--user", "restart", ...units]);
}

export async function serviceStatusText(
  options: { executor?: ServiceExecutor; units?: string[] } = {},
): Promise<{ text: string; active: boolean }> {
  const executor = options.executor ?? createDefaultExecutor();
  const units = options.units ?? [OPENCODE_UNIT, BRIDGE_UNIT];
  const result = await executor.run("systemctl", ["--user", "is-active", ...units], {
    allowFailure: true,
  });
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  const text = units.map((unit, index) => `${unit}: ${lines[index] ?? "unknown"}`).join("\n");
  return { text, active: result.exitCode === 0 };
}

export async function showLogs(options: {
  executor?: ServiceExecutor;
  lines?: number;
  follow?: boolean;
}): Promise<ServiceCommandResult> {
  const executor = options.executor ?? createDefaultExecutor();
  const lines = Math.max(1, Math.min(5000, Math.floor(options.lines ?? DEFAULT_LINES)));
  const args = [
    "--user",
    "-u",
    BRIDGE_UNIT,
    "-u",
    OPENCODE_UNIT,
    "-n",
    String(lines),
    ...(options.follow === true ? ["--follow"] : ["--no-pager"]),
  ];
  return executor.run("journalctl", args, {
    ...(options.follow === true ? { inherit: true } : {}),
    allowFailure: true,
  });
}

export async function rebuildService(options: {
  packageRoot?: string;
  executor?: ServiceExecutor;
  pnpmCommand?: string;
  restart?: boolean;
}): Promise<{ restarted: boolean }> {
  const packageRoot = resolve(options.packageRoot ?? servicePackageRoot());
  if (!existsSync(join(packageRoot, "pnpm-lock.yaml"))) {
    throw new Error(
      `Service rebuild is only available from a source checkout (missing pnpm-lock.yaml in ${packageRoot}).`,
    );
  }
  const executor = options.executor ?? createDefaultExecutor();
  const pnpm = options.pnpmCommand ?? (process.platform === "win32" ? "pnpm.cmd" : "pnpm");
  await executor.run(pnpm, ["build"], { cwd: packageRoot, inherit: true });
  if (options.restart !== false) {
    await executor.run("systemctl", ["--user", "restart", BRIDGE_UNIT]);
    return { restarted: true };
  }
  return { restarted: false };
}

export async function serviceDoctor(options: {
  plan?: ServicePlan;
  configPath?: string;
  executor?: ServiceExecutor;
}): Promise<ServiceDoctorResult> {
  const executor = options.executor ?? createDefaultExecutor();
  const checks: DoctorCheck[] = [];
  const add = (id: string, ok: boolean, label: string, detail: string): void => {
    checks.push({ id, ok, label, detail });
  };
  const plan = options.plan ?? null;
  const unitDir = plan?.unitDir ?? defaultUnitDir();

  if (options.configPath !== undefined) {
    add("config", existsSync(options.configPath), "配置文件", resolve(options.configPath));
  }
  add("node", existsSync(process.execPath), "Node 可执行文件", process.execPath);

  if (plan !== null) {
    add("dist", existsSync(plan.entryPath), "构建产物", plan.entryPath);
    add(
      "env",
      existsSync(plan.envPath),
      "环境文件",
      existsSync(plan.envPath)
        ? plan.envPath
        : `未找到（unit 使用可选 EnvironmentFile）: ${plan.envPath}`,
    );
  }

  const bridgeUnit = plan?.bridgeUnitPath ?? join(unitDir, BRIDGE_UNIT);
  const opencodeUnit = plan?.opencodeUnitPath ?? join(unitDir, OPENCODE_UNIT);
  add("unit-bridge", existsSync(bridgeUnit), "桥接 unit", bridgeUnit);
  add("unit-opencode", existsSync(opencodeUnit), "OpenCode unit", opencodeUnit);

  const active = await executor
    .run("systemctl", ["--user", "is-active", BRIDGE_UNIT, OPENCODE_UNIT], {
      allowFailure: true,
    })
    .catch((error: unknown) => ({
      exitCode: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    }));
  const activeLines = active.stdout.trim().split(/\r?\n/);
  const bridgeActive = activeLines[0]?.trim() ?? "";
  const opencodeActive = activeLines[1]?.trim() ?? "";
  add(
    "active-bridge",
    bridgeActive === "active",
    "桥接服务",
    bridgeActive || active.stderr.trim() || "unknown",
  );
  add(
    "active-opencode",
    opencodeActive === "active",
    "OpenCode 服务",
    opencodeActive || active.stderr.trim() || "unknown（bridge 会懒重试）",
  );

  if (options.configPath !== undefined) {
    const result = await checkHealth(options.configPath).catch((error: unknown) => ({
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    }));
    add("health", result.ok, "健康检查", result.detail);
  }

  return { ok: checks.every((check) => check.ok || check.id === "active-opencode"), checks };
}

async function checkHealth(configPath: string): Promise<{ ok: boolean; detail: string }> {
  const { loadConfig } = await import("../config/loader.js");
  const loaded = await loadConfig(configPath, { checkPaths: false });
  const host =
    loaded.config.server.host === "0.0.0.0" || loaded.config.server.host === "::"
      ? "127.0.0.1"
      : loaded.config.server.host;
  const url = `http://${host}:${loaded.config.server.port}${loaded.config.server.health_path}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
  const body = await response.text();
  return {
    ok: response.ok,
    detail: `${url} -> HTTP ${response.status}${body.length > 0 ? ` ${body.slice(0, 200)}` : ""}`,
  };
}

function safeUserName(): string {
  try {
    return userInfo().username;
  } catch {
    return "root";
  }
}

async function readText(path: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(path, "utf8");
}
