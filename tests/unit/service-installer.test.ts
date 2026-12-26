import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import {
  installService,
  rebuildService,
  restartService,
  type ServiceExecutor,
  serviceDoctor,
  serviceStatusText,
  showLogs,
  uninstallService,
} from "../../src/systemd/commands.js";
import {
  assertSupportedNodeVersion,
  planServiceInstall,
  servicePackageRoot,
} from "../../src/systemd/plan.js";
import { BRIDGE_UNIT, renderBridgeUnit } from "../../src/systemd/units.js";
import { makeTestConfig } from "../helpers/fakes.js";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "qq-service-"));
  const packageRoot = join(root, "app");
  await mkdir(join(packageRoot, "dist"), { recursive: true });
  await writeFile(join(packageRoot, "dist", "main.js"), "// entry\n");
  const configPath = join(root, "config.yaml");
  await writeFile(configPath, "version: 2\n");
  const envPath = join(root, ".env");
  await writeFile(envPath, "NAPCAT_ACCESS_TOKEN=test\n");
  const config = makeTestConfig({ projectPath: root });
  const unitDir = join(root, "systemd-user");
  return { root, packageRoot, configPath, envPath, config, unitDir };
}

describe("systemd bridge service installer", () => {
  it("resolves the package root two levels above src/systemd", () => {
    expect(existsSync(join(servicePackageRoot(), "package.json"))).toBe(true);
    expect(servicePackageRoot()).toBe(join(import.meta.dirname, "../.."));
  });

  it("renders a bridge-only unit with PATH, NODE_ENV, OPENCODE_CONFIG_DIR and EnvironmentFile", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
      env: { OPENCODE_CONFIG_DIR: "/tmp/opencode-profile" },
    });
    expect(plan.entryPath).toBe(join(packageRoot, "dist", "main.js"));
    expect(plan.configDir).toBe("/tmp/opencode-profile");
    expect("opencodeUnit" in plan).toBe(false);
    expect("opencodeUnitPath" in plan).toBe(false);
    expect("opencodePath" in plan).toBe(false);
    expect("opencodeArgs" in plan).toBe(false);

    expect(plan.bridgeUnit).toContain("Environment=NODE_ENV=production");
    const expectedPath = [
      ...new Set([
        dirname(process.execPath),
        "%h/.local/bin",
        "%h/.opencode/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ]),
    ].join(":");
    expect(plan.bridgeUnit).toContain(`Environment=PATH=${expectedPath}`);
    expect(plan.bridgeUnit).toContain("Environment=OPENCODE_CONFIG_DIR=/tmp/opencode-profile");
    expect(plan.bridgeUnit).toContain(`EnvironmentFile=-${envPath}`);
    expect(plan.bridgeUnit).toContain(
      `${process.execPath} ${plan.entryPath} start --config ${configPath}`,
    );
    expect(plan.bridgeUnit).toContain("After=network-online.target\nWants=network-online.target");
    expect(plan.bridgeUnit).not.toContain("opencode.service");
    expect(plan.bridgeUnit).toContain("Restart=on-failure");
    expect(plan.bridgeUnit).toContain("RestartSec=5");
    expect(plan.bridgeUnit).toContain("TimeoutStopSec=20");
    expect(plan.bridgeUnit).toContain("KillSignal=SIGTERM");
    expect(plan.bridgeUnit).toContain("NoNewPrivileges=true");
    expect(plan.bridgeUnit).toContain("PrivateTmp=true");
    expect(plan.bridgeUnitPath).toBe(join(unitDir, BRIDGE_UNIT));
    expect(plan.warnings).toEqual([]);
  });

  it("prefers config.opencode.config_dir over the install environment", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    config.opencode.config_dir = "/tmp/configured-profile";
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
      env: { OPENCODE_CONFIG_DIR: "/tmp/env-profile" },
    });
    expect(plan.configDir).toBe("/tmp/configured-profile");
    expect(plan.bridgeUnit).toContain("Environment=OPENCODE_CONFIG_DIR=/tmp/configured-profile");
    expect(plan.bridgeUnit).not.toContain("/tmp/env-profile");
  });

  it("dedupes PATH entries, omits optional fields and warns about a missing env file", async () => {
    const { root, packageRoot, configPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath: join(root, "missing.env"),
      unitDir,
      nodePath: "/bin/sh",
      env: { PATH: "" },
    });
    expect(plan.bridgeUnit).toContain(
      "Environment=PATH=/bin:%h/.local/bin:%h/.opencode/bin:/usr/local/bin:/usr/bin",
    );
    expect(plan.bridgeUnit).not.toContain("OPENCODE_CONFIG_DIR");
    expect(plan.configDir).toBeNull();
    expect(plan.warnings).toEqual([
      `Environment file not found (unit uses EnvironmentFile=-): ${join(root, "missing.env")}`,
    ]);
  });

  it("quotes paths containing spaces in ExecStart and environment", () => {
    const unit = renderBridgeUnit({
      packageRoot: "/home/me/my app",
      nodePath: "/usr/bin/node",
      entryPath: "/home/me/my app/dist/main.js",
      configPath: "/home/me/my config.yaml",
      configDir: "/home/me/Open Code",
    });
    expect(unit).toContain("WorkingDirectory=/home/me/my app");
    expect(unit).toContain('"/home/me/my config.yaml"');
    expect(unit).toContain('Environment="OPENCODE_CONFIG_DIR=/home/me/Open Code"');
  });

  it("validates Node version and fails fast when config, node or artifacts are missing", async () => {
    expect(() => assertSupportedNodeVersion("22.11.0")).not.toThrow();
    expect(() => assertSupportedNodeVersion("v23.1.0")).not.toThrow();
    expect(() => assertSupportedNodeVersion("22.10.9")).toThrow("Node.js >= 22.11");
    expect(() => assertSupportedNodeVersion("20.18.0")).toThrow("Node.js >= 22.11");

    const { root, packageRoot, configPath, config, unitDir, envPath } = await setup();
    expect(() =>
      planServiceInstall({
        config,
        configPath: join(root, "missing.yaml"),
        packageRoot,
        envPath,
        unitDir,
        nodePath: process.execPath,
      }),
    ).toThrow("Configuration file not found");

    const emptyRoot = await mkdtemp(join(tmpdir(), "qq-service-empty-"));
    expect(() =>
      planServiceInstall({
        config,
        configPath,
        packageRoot: emptyRoot,
        envPath,
        unitDir,
        nodePath: process.execPath,
      }),
    ).toThrow("Missing built entry");

    expect(() =>
      planServiceInstall({
        config,
        configPath,
        packageRoot,
        envPath,
        unitDir,
        nodePath: join(root, "missing-node"),
      }),
    ).toThrow("Node executable not found");
  });

  it("installs the bridge unit, backs up changed files, enables/restarts and waits for active + health", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
    });
    expect(plan.healthUrl).toBe("http://127.0.0.1:8787/health");
    await mkdir(unitDir, { recursive: true });
    await writeFile(plan.bridgeUnitPath, "old unit\n");
    const calls: Array<{ command: string; args: string[]; allowFailure?: boolean }> = [];
    const sleeps: number[] = [];
    const healthUrls: string[] = [];
    let activePolls = 0;
    const executor: ServiceExecutor = {
      run: async (command, args, options = {}) => {
        calls.push({ command, args, ...(options.allowFailure ? { allowFailure: true } : {}) });
        if (command === "systemctl" && args.includes("is-active")) {
          activePolls += 1;
          return { exitCode: activePolls >= 2 ? 0 : 3, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "active\n", stderr: "" };
      },
    };
    const result = await installService({
      plan,
      executor,
      enableLinger: false,
      healthCheck: async (url) => {
        healthUrls.push(url);
        return { ok: true, detail: `${url} -> HTTP 200` };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(healthUrls).toEqual(["http://127.0.0.1:8787/health"]);
    expect(await readFile(plan.bridgeUnitPath, "utf8")).toBe(plan.bridgeUnit);
    expect(existsSync(join(unitDir, "opencode.service"))).toBe(false);
    expect(result.bridgeChanged).toBe(true);
    expect(result.backups).toHaveLength(1);
    expect(await readFile(result.backups[0] ?? "", "utf8")).toBe("old unit\n");
    expect(result.lingerEnabled).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(calls).toEqual([
      { command: "systemctl", args: ["--user", "daemon-reload"] },
      { command: "systemctl", args: ["--user", "enable", BRIDGE_UNIT] },
      { command: "systemctl", args: ["--user", "restart", BRIDGE_UNIT] },
      {
        command: "systemctl",
        args: ["--user", "is-active", "--quiet", BRIDGE_UNIT],
        allowFailure: true,
      },
      {
        command: "systemctl",
        args: ["--user", "is-active", "--quiet", BRIDGE_UNIT],
        allowFailure: true,
      },
    ]);
    expect(sleeps).toEqual([500]);
    expect(calls.some((call) => call.args.includes("opencode.service"))).toBe(false);
  });

  it("skips start actions with --no-start and avoids backups when the unit is unchanged", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
    });
    const calls: string[][] = [];
    const executor: ServiceExecutor = {
      run: async (command, args) => {
        calls.push([command, ...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const first = await installService({
      plan,
      executor,
      enableLinger: false,
      start: false,
    });
    expect(first.bridgeChanged).toBe(true);
    expect(first.backups).toEqual([]);
    expect(calls).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "opencode-qq.service"],
    ]);

    calls.length = 0;
    const second = await installService({
      plan,
      executor,
      enableLinger: false,
      start: false,
    });
    expect(second.bridgeChanged).toBe(false);
    expect(second.backups).toEqual([]);
    expect(calls).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "opencode-qq.service"],
    ]);
  });

  it("polls /health after activation and reports the health URL on timeout", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    config.server.port = 8899;
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
    });
    const executor: ServiceExecutor = {
      run: async (_command, args) => {
        if (args.includes("is-active")) return { exitCode: 0, stdout: "active\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const urls: string[] = [];
    const sleeps: number[] = [];
    await expect(
      installService({
        plan,
        executor,
        enableLinger: false,
        healthTimeoutMs: 1000,
        healthCheck: async (url) => {
          urls.push(url);
          throw new Error("ECONNREFUSED");
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).rejects.toThrow(
      `Bridge service ${BRIDGE_UNIT} is active but health check failed within 1s (http://127.0.0.1:8899/health): ECONNREFUSED. Check logs with \`journalctl --user -u ${BRIDGE_UNIT} -n 30 --no-pager\`.`,
    );
    expect(urls).toEqual(["http://127.0.0.1:8899/health", "http://127.0.0.1:8899/health"]);
    expect(sleeps).toEqual([500]);

    let healthCalls = 0;
    const result = await installService({
      plan,
      executor,
      enableLinger: false,
      healthTimeoutMs: 1000,
      healthCheck: async () => {
        healthCalls += 1;
        return healthCalls >= 2
          ? { ok: true, detail: "HTTP 200" }
          : { ok: false, detail: "HTTP 503" };
      },
      sleep: async () => undefined,
    });
    expect(healthCalls).toBe(2);
    expect(result.bridgeChanged).toBe(false);
  });

  it("fails with an actionable message when the service never becomes active", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
    });
    let sleeps = 0;
    const executor: ServiceExecutor = {
      run: async (_command, args) => {
        if (args.includes("is-active")) return { exitCode: 3, stdout: "inactive\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    await expect(
      installService({
        plan,
        executor,
        enableLinger: false,
        activeTimeoutMs: 1500,
        sleep: async () => {
          sleeps += 1;
        },
      }),
    ).rejects.toThrow(
      `Bridge service ${BRIDGE_UNIT} did not become active within 2s. Check logs with \`journalctl --user -u ${BRIDGE_UNIT} -n 30 --no-pager\`.`,
    );
    expect(sleeps).toBe(2);
  });

  it("enables linger and warns when loginctl fails", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
    });
    const success = await installService({
      plan,
      start: false,
      executor: {
        run: async () => ({ exitCode: 0, stdout: "active\n", stderr: "" }),
      },
    });
    expect(success.lingerEnabled).toBe(true);
    expect(success.warnings).toEqual([]);

    const failed = await installService({
      plan,
      start: false,
      executor: {
        run: async (command) => {
          if (command === "loginctl") return { exitCode: 1, stdout: "", stderr: "denied\n" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(failed.lingerEnabled).toBe(false);
    expect(failed.warnings.some((warning) => warning.includes("loginctl enable-linger"))).toBe(
      true,
    );
  });

  it("uninstalls only the bridge unit and keeps config/data", async () => {
    const { root, packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
    });
    await installService({
      plan,
      start: false,
      enableLinger: false,
      executor: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    });
    const calls: Array<{ command: string; args: string[]; allowFailure?: boolean }> = [];
    const executor: ServiceExecutor = {
      run: async (command, args, options = {}) => {
        calls.push({ command, args, ...(options.allowFailure ? { allowFailure: true } : {}) });
        if (args.includes("disable")) return { exitCode: 5, stdout: "", stderr: "not loaded" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const result = await uninstallService({ unitDir, executor });
    expect(result).toEqual({ unitPath: plan.bridgeUnitPath, removed: true });
    expect(existsSync(plan.bridgeUnitPath)).toBe(false);
    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(envPath)).toBe(true);
    expect(existsSync(root)).toBe(true);
    expect(calls).toEqual([
      {
        command: "systemctl",
        args: ["--user", "disable", "--now", BRIDGE_UNIT],
        allowFailure: true,
      },
      { command: "systemctl", args: ["--user", "daemon-reload"] },
    ]);

    const again = await uninstallService({ unitDir, executor });
    expect(again.removed).toBe(false);
  });

  it("targets only the bridge unit for status, logs and restart", async () => {
    const calls: string[][] = [];
    const executor: ServiceExecutor = {
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (args.includes("is-active")) {
          return { exitCode: 0, stdout: "active\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "log line\n", stderr: "" };
      },
    };
    const status = await serviceStatusText({ executor });
    expect(status).toMatchObject({
      active: true,
      text: `${BRIDGE_UNIT}: active`,
    });
    await showLogs({ executor, lines: 50 });
    await showLogs({ executor, lines: 10, follow: true });
    await restartService({ executor });
    expect(calls).toContainEqual(["systemctl", "--user", "is-active", BRIDGE_UNIT]);
    expect(calls).toContainEqual([
      "journalctl",
      "--user",
      "-u",
      BRIDGE_UNIT,
      "-n",
      "50",
      "--no-pager",
    ]);
    expect(calls).toContainEqual([
      "journalctl",
      "--user",
      "-u",
      BRIDGE_UNIT,
      "-n",
      "10",
      "--follow",
    ]);
    expect(calls).toContainEqual(["systemctl", "--user", "restart", BRIDGE_UNIT]);
    expect(calls.flat().some((arg) => arg.includes("opencode.service"))).toBe(false);
    expect(calls.flat().filter((arg) => arg === BRIDGE_UNIT)).toHaveLength(4);
  });

  it("reports bridge-only doctor checks and treats degraded HTTP 200 health as ok", async () => {
    const { root, packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
    });
    await installService({
      plan,
      start: false,
      enableLinger: false,
      executor: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    });
    let healthStatus = 200;
    const server = createServer((_request, response) => {
      response.writeHead(healthStatus, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "degraded" }));
    });
    await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("missing address");
      const healthConfig = makeTestConfig({ projectPath: root });
      healthConfig.server.port = address.port;
      const healthConfigPath = join(root, "health-config.yaml");
      await writeFile(healthConfigPath, stringify(healthConfig));
      const executor: ServiceExecutor = {
        run: async (command, args) => {
          if (command === "systemctl" && args.includes("is-active")) {
            return { exitCode: 0, stdout: "active\n", stderr: "" };
          }
          if (command === "loginctl") return { exitCode: 0, stdout: "yes\n", stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      };
      const doctor = await serviceDoctor({ plan, configPath: healthConfigPath, executor });
      expect(doctor.checks.map((check) => check.id)).toEqual([
        "config",
        "node",
        "dist",
        "env",
        "unit-bridge",
        "active-bridge",
        "linger",
        "health",
      ]);
      expect(doctor.checks.find((check) => check.id === "health")).toMatchObject({ ok: true });
      expect(doctor.checks.find((check) => check.id === "health")?.detail).toContain("HTTP 200");
      expect(doctor.ok).toBe(true);
      expect(doctor.checks.some((check) => check.id.includes("opencode"))).toBe(false);

      healthStatus = 503;
      const unhealthy = await serviceDoctor({ plan, configPath: healthConfigPath, executor });
      expect(unhealthy.checks.find((check) => check.id === "health")?.ok).toBe(false);
      expect(unhealthy.ok).toBe(false);
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }

    // Unreachable health endpoint fails the health check but still reports units.
    const unreachable = await serviceDoctor({
      plan,
      configPath,
      executor: {
        run: async (command, args) => {
          if (command === "systemctl" && args.includes("is-active")) {
            return { exitCode: 0, stdout: "active\n", stderr: "" };
          }
          if (command === "loginctl") return { exitCode: 0, stdout: "no\n", stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(unreachable.checks.find((check) => check.id === "unit-bridge")?.ok).toBe(true);
    expect(unreachable.checks.find((check) => check.id === "active-bridge")?.ok).toBe(true);
    expect(unreachable.checks.find((check) => check.id === "linger")).toMatchObject({ ok: false });
    expect(unreachable.checks.find((check) => check.id === "health")?.ok).toBe(false);
    expect(unreachable.ok).toBe(false);
  });

  it("rebuilds from a source checkout and restarts only the bridge", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
    });
    expect(plan.bridgeUnitPath).toBe(join(unitDir, BRIDGE_UNIT));
    const calls: string[][] = [];
    const executor: ServiceExecutor = {
      run: async (command, args) => {
        calls.push([command, ...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    await expect(rebuildService({ packageRoot, executor })).rejects.toThrow(
      "only available from a source checkout",
    );
    await writeFile(join(packageRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const rebuilt = await rebuildService({ packageRoot, executor, pnpmCommand: "pnpm" });
    expect(rebuilt.restarted).toBe(true);
    expect(calls).toContainEqual(["pnpm", "build"]);
    expect(calls).toContainEqual(["systemctl", "--user", "restart", BRIDGE_UNIT]);
    const skipped = await rebuildService({
      packageRoot,
      executor,
      pnpmCommand: "pnpm",
      restart: false,
    });
    expect(skipped.restarted).toBe(false);
  });
});
