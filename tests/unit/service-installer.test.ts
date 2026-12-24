import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  installService,
  rebuildService,
  type ServiceExecutor,
  serviceDoctor,
  serviceStatusText,
} from "../../src/systemd/commands.js";
import { planServiceInstall, servicePackageRoot } from "../../src/systemd/plan.js";
import {
  BRIDGE_UNIT,
  OPENCODE_UNIT,
  renderBridgeUnit,
  renderOpencodeUnit,
} from "../../src/systemd/units.js";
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

describe("systemd service installer", () => {
  it("resolves the package root two levels above src/systemd", () => {
    expect(existsSync(join(servicePackageRoot(), "package.json"))).toBe(true);
    expect(servicePackageRoot()).toBe(join(import.meta.dirname, "../.."));
  });

  it("renders units with absolute node path, EnvironmentFile and restart semantics", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
      opencodePath: "/opt/opencode/bin/opencode",
      env: { OPENCODE_CONFIG_DIR: "/tmp/opencode-profile" },
    });
    expect(plan.entryPath).toBe(join(packageRoot, "dist", "main.js"));
    expect(plan.opencodeUnit).toContain(`ExecStart=/opt/opencode/bin/opencode serve --service`);
    expect(plan.opencodeUnit).toContain("Restart=on-failure");
    expect(plan.opencodeUnit).toContain("TimeoutStopSec=20");
    expect(plan.opencodeUnit).toContain("OPENCODE_CONFIG_DIR=/tmp/opencode-profile");
    expect(plan.bridgeUnit).toContain(`EnvironmentFile=-${envPath}`);
    expect(plan.bridgeUnit).toContain(
      `${process.execPath} ${plan.entryPath} start --config ${configPath}`,
    );
    expect(plan.bridgeUnit).toContain("After=network-online.target opencode.service");
    expect(plan.bridgeUnitPath).toBe(join(unitDir, BRIDGE_UNIT));
    expect(plan.opencodeUnitPath).toBe(join(unitDir, OPENCODE_UNIT));
  });

  it("quotes paths containing spaces in ExecStart", () => {
    const unit = renderBridgeUnit({
      packageRoot: "/home/me/my app",
      nodePath: "/usr/bin/node",
      entryPath: "/home/me/my app/dist/main.js",
      configPath: "/home/me/my config.yaml",
    });
    expect(unit).toContain("WorkingDirectory=/home/me/my app");
    expect(unit).toContain('"/home/me/my config.yaml"');
    const opencode = renderOpencodeUnit({
      packageRoot: "/home/me/my app",
      opencodePath: "/opt/Open Code/opencode",
      opencodeArgs: ["serve", "--service"],
    });
    expect(opencode).toContain('ExecStart="/opt/Open Code/opencode" serve --service');
  });

  it("fails fast when build artifacts or config are missing", async () => {
    const { root, packageRoot, configPath, config, unitDir, envPath } = await setup();
    expect(() =>
      planServiceInstall({
        config,
        configPath: join(root, "missing.yaml"),
        packageRoot,
        envPath,
        unitDir,
        nodePath: process.execPath,
        opencodePath: "/usr/bin/opencode",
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
        opencodePath: "/usr/bin/opencode",
      }),
    ).toThrow("Missing built entry");

    expect(() =>
      planServiceInstall({
        config,
        configPath,
        packageRoot,
        envPath,
        unitDir,
        nodePath: process.execPath,
        env: { PATH: "" },
      }),
    ).toThrow("OpenCode executable");
  });

  it("writes units, backs up changed files and invokes systemctl/loginctl", async () => {
    const { packageRoot, configPath, envPath, config, unitDir, root } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
      opencodePath: "/usr/bin/opencode",
    });
    await mkdir(unitDir, { recursive: true });
    await writeFile(plan.bridgeUnitPath, "old unit\n");
    const calls: Array<{ command: string; args: string[] }> = [];
    const executor: ServiceExecutor = {
      run: async (command, args) => {
        calls.push({ command, args });
        return { exitCode: 0, stdout: "active\n", stderr: "" };
      },
    };
    const result = await installService({ plan, executor, enableLinger: false });
    expect(await readFile(plan.bridgeUnitPath, "utf8")).toContain("[Service]");
    expect(await readFile(plan.opencodeUnitPath, "utf8")).toContain("OpenCode V2 service");
    expect(result.backups).toHaveLength(1);
    expect(result.lingerEnabled).toBe(false);
    expect(calls[0]).toEqual({ command: "systemctl", args: ["--user", "daemon-reload"] });
    expect(calls.some((call) => call.args.includes("enable") && call.args.includes("--now"))).toBe(
      true,
    );
    expect(
      calls.some(
        (call) => call.args.includes("opencode-qq.service") || call.args.includes("restart"),
      ),
    ).toBe(true);
    expect(root).toBeTruthy();
  });

  it("reports status, doctor checks and rebuild constraints", async () => {
    const { packageRoot, configPath, envPath, config, unitDir } = await setup();
    const plan = planServiceInstall({
      config,
      configPath,
      packageRoot,
      envPath,
      unitDir,
      nodePath: process.execPath,
      opencodePath: "/usr/bin/opencode",
    });
    await installService({
      plan,
      enableLinger: false,
      executor: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    });
    const calls: string[][] = [];
    const executor: ServiceExecutor = {
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (args.includes("is-active")) {
          return { exitCode: 0, stdout: "active\nactive\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const status = await serviceStatusText({ executor });
    expect(status).toMatchObject({ active: true });
    expect(status.text).toContain("opencode-qq.service: active");

    // Doctor without a listening server fails the health check, but checks units.
    const doctor = await serviceDoctor({ plan, configPath, executor });
    expect(doctor.checks.find((check) => check.id === "unit-bridge")?.ok).toBe(true);
    expect(doctor.checks.find((check) => check.id === "active-bridge")?.ok).toBe(true);
    expect(doctor.checks.find((check) => check.id === "health")?.ok).toBe(false);

    await expect(rebuildService({ packageRoot, executor })).rejects.toThrow(
      "only available from a source checkout",
    );
    await writeFile(join(packageRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const rebuilt = await rebuildService({ packageRoot, executor, pnpmCommand: "pnpm" });
    expect(rebuilt.restarted).toBe(true);
    expect(calls.some((call) => call[0] === "pnpm" && call[1] === "build")).toBe(true);
  });
});
