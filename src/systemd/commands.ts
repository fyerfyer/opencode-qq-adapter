import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { backupFile, readTextIfExists, writePublicFile } from "../util/files.js";
import { bridgeHealthUrl, defaultUnitDir, type ServicePlan, servicePackageRoot } from "./plan.js";
import { BRIDGE_UNIT } from "./units.js";

export interface HealthProbeResult {
  ok: boolean;
  detail: string;
}

export type HealthProbe = (url: string) => Promise<HealthProbeResult>;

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
  bridgeChanged: boolean;
  lingerEnabled: boolean;
  warnings: string[];
}

export interface ServiceUninstallResult {
  unitPath: string;
  removed: boolean;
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
const ACTIVE_TIMEOUT_MS = 15_000;
const ACTIVE_POLL_INTERVAL_MS = 500;
const HEALTH_TIMEOUT_MS = 15_000;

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
  sleep?: (ms: number) => Promise<void>;
  activeTimeoutMs?: number;
  healthTimeoutMs?: number;
  healthCheck?: HealthProbe;
}): Promise<ServiceInstallResult> {
  const executor = options.executor ?? createDefaultExecutor();
  const plan = options.plan;
  mkdirSync(plan.unitDir, { recursive: true, mode: 0o755 });
  const backups: string[] = [];
  const existed = existsSync(plan.bridgeUnitPath);
  const existing = existed ? readTextIfExists(plan.bridgeUnitPath) : null;
  const bridgeChanged = existing !== plan.bridgeUnit;
  if (existed && bridgeChanged) {
    const backup = backupFile(plan.bridgeUnitPath);
    if (backup !== null) backups.push(backup);
  }
  writePublicFile(plan.bridgeUnitPath, plan.bridgeUnit);
  await executor.run("systemctl", ["--user", "daemon-reload"]);
  await executor.run("systemctl", ["--user", "enable", BRIDGE_UNIT]);
  if (options.start !== false) {
    await executor.run("systemctl", ["--user", "restart", BRIDGE_UNIT]);
    const timeoutMs = options.activeTimeoutMs ?? ACTIVE_TIMEOUT_MS;
    const active = await waitForBridgeActive(executor, {
      sleep: options.sleep ?? defaultSleep,
      timeoutMs,
      intervalMs: ACTIVE_POLL_INTERVAL_MS,
    });
    if (!active) {
      throw new Error(
        `Bridge service ${BRIDGE_UNIT} did not become active within ${Math.round(timeoutMs / 1000)}s. Check logs with \`journalctl --user -u ${BRIDGE_UNIT} -n 30 --no-pager\`.`,
      );
    }
    const healthTimeoutMs = options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    const health = await waitForBridgeHealth(plan.healthUrl, {
      check: options.healthCheck ?? checkHealthUrl,
      sleep: options.sleep ?? defaultSleep,
      timeoutMs: healthTimeoutMs,
      intervalMs: ACTIVE_POLL_INTERVAL_MS,
    });
    if (!health.ok) {
      throw new Error(
        `Bridge service ${BRIDGE_UNIT} is active but health check failed within ${Math.round(healthTimeoutMs / 1000)}s (${plan.healthUrl})${health.detail.length > 0 ? `: ${health.detail}` : ""}. Check logs with \`journalctl --user -u ${BRIDGE_UNIT} -n 30 --no-pager\`.`,
      );
    }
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
  return { plan, backups, bridgeChanged, lingerEnabled, warnings };
}

export async function uninstallService(
  options: { unitDir?: string; executor?: ServiceExecutor } = {},
): Promise<ServiceUninstallResult> {
  const executor = options.executor ?? createDefaultExecutor();
  const unitDir = resolve(options.unitDir ?? defaultUnitDir());
  const unitPath = join(unitDir, BRIDGE_UNIT);
  await executor
    .run("systemctl", ["--user", "disable", "--now", BRIDGE_UNIT], { allowFailure: true })
    .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
  let removed = false;
  if (existsSync(unitPath)) {
    rmSync(unitPath, { force: true });
    removed = true;
  }
  await executor.run("systemctl", ["--user", "daemon-reload"]);
  return { unitPath, removed };
}

export async function restartService(options: { executor?: ServiceExecutor } = {}): Promise<void> {
  const executor = options.executor ?? createDefaultExecutor();
  await executor.run("systemctl", ["--user", "restart", BRIDGE_UNIT]);
}

export async function serviceStatusText(
  options: { executor?: ServiceExecutor; units?: string[] } = {},
): Promise<{ text: string; active: boolean }> {
  const executor = options.executor ?? createDefaultExecutor();
  const units = options.units ?? [BRIDGE_UNIT];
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
  const nodePath = plan?.nodePath ?? process.execPath;
  add("node", existsSync(nodePath), "Node 可执行文件", nodePath);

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
  add("unit-bridge", existsSync(bridgeUnit), "桥接 unit", bridgeUnit);

  const active = await executor
    .run("systemctl", ["--user", "is-active", BRIDGE_UNIT], { allowFailure: true })
    .catch((error: unknown) => ({
      exitCode: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    }));
  const bridgeActive = active.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  add(
    "active-bridge",
    bridgeActive === "active",
    "桥接服务",
    bridgeActive || active.stderr.trim() || "unknown",
  );

  const user = process.env.USER ?? safeUserName();
  const linger = await executor
    .run("loginctl", ["show-user", user, "-p", "Linger", "--value"], { allowFailure: true })
    .catch((error: unknown) => ({
      exitCode: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    }));
  const lingerEnabled = linger.exitCode === 0 && linger.stdout.trim() === "yes";
  add(
    "linger",
    lingerEnabled,
    "Linger",
    lingerEnabled
      ? `enabled for ${user}`
      : `not enabled (run: loginctl enable-linger ${user})${linger.stderr.trim() ? `: ${linger.stderr.trim()}` : ""}`,
  );

  if (options.configPath !== undefined) {
    const result = await checkHealth(options.configPath).catch((error: unknown) => ({
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    }));
    add("health", result.ok, "健康检查", result.detail);
  }

  return { ok: checks.every((check) => check.ok), checks };
}

async function waitForBridgeActive(
  executor: ServiceExecutor,
  options: { sleep: (ms: number) => Promise<void>; timeoutMs: number; intervalMs: number },
): Promise<boolean> {
  const attempts = Math.max(1, Math.ceil(options.timeoutMs / options.intervalMs));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await executor
      .run("systemctl", ["--user", "is-active", "--quiet", BRIDGE_UNIT], {
        allowFailure: true,
      })
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    if (result.exitCode === 0) return true;
    if (attempt < attempts - 1) await options.sleep(options.intervalMs);
  }
  return false;
}

async function waitForBridgeHealth(
  url: string,
  options: {
    check: HealthProbe;
    sleep: (ms: number) => Promise<void>;
    timeoutMs: number;
    intervalMs: number;
  },
): Promise<HealthProbeResult> {
  const attempts = Math.max(1, Math.ceil(options.timeoutMs / options.intervalMs));
  let last: HealthProbeResult = { ok: false, detail: "" };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      last = await options.check(url);
    } catch (error) {
      last = { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    if (last.ok) return last;
    if (attempt < attempts - 1) await options.sleep(options.intervalMs);
  }
  return last;
}

async function checkHealth(configPath: string): Promise<HealthProbeResult> {
  const { loadConfig } = await import("../config/loader.js");
  const loaded = await loadConfig(configPath, { checkPaths: false });
  return checkHealthUrl(bridgeHealthUrl(loaded.config));
}

async function checkHealthUrl(url: string): Promise<HealthProbeResult> {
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

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
