import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { runCli } from "../../src/cli.js";
import { FakeNapCatServer } from "../helpers/fake-napcat.js";

const disposers: Array<() => Promise<void>> = [];
const originalExitCode = process.exitCode;

afterEach(async () => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
});

async function setupDoctor(options: { online?: boolean; loginInfoFailure?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "qq-doctor-"));
  disposers.push(async () => rm(root, { recursive: true, force: true }));
  const projectPath = join(root, "project");
  await mkdir(projectPath, { recursive: true });

  const napcat = new FakeNapCatServer();
  await napcat.start("test-token");
  napcat.online = options.online ?? true;
  napcat.loginInfoFailure = options.loginInfoFailure ?? null;
  disposers.push(async () => napcat.stop());

  const openCodeServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ version: "2.0.32", pid: process.pid }));
  });
  await new Promise<void>((resolvePromise) =>
    openCodeServer.listen(0, "127.0.0.1", resolvePromise),
  );
  disposers.push(
    async () =>
      new Promise<void>((resolvePromise) => {
        openCodeServer.closeAllConnections();
        openCodeServer.close(() => resolvePromise());
      }),
  );
  const address = openCodeServer.address();
  if (address === null || typeof address === "string") throw new Error("missing address");

  const configPath = join(root, "config.yaml");
  await writeFile(
    configPath,
    stringify({
      version: 3,
      onebot: {
        url: napcat.url,
        access_token: "test-token",
      },
      opencode: {
        service: {
          mode: "off",
          base_url: `http://127.0.0.1:${address.port}`,
        },
      },
      storage: {
        database_path: join(root, "bridge.db"),
        inbox_dir: join(root, "inbox"),
      },
      default_project: "demo",
      users: {
        "20000": { role: "owner", projects: ["*"] },
      },
      projects: {
        demo: { path: projectPath },
      },
      admin: { enabled: false },
    }),
    "utf8",
  );
  return { configPath };
}

async function runDoctor(configPath: string): Promise<string[]> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((value) => String(value)).join(" "));
  });
  await runCli(["node", "opencode-qq", "doctor", "--config", configPath]);
  return lines;
}

describe("opencode-qq doctor OneBot checks", () => {
  it("reports the connected login when QQ is online", async () => {
    const { configPath } = await setupDoctor();
    const lines = await runDoctor(configPath);
    const output = lines.join("\n");
    expect(output).toContain("✓ OneBot forward: connected as FakeNapCat (10000)");
    expect(output).not.toContain("OneBot QQ login");
    expect(process.exitCode).toBe(0);
  });

  it("fails with an offline message when get_status reports QQ offline", async () => {
    const { configPath } = await setupDoctor({ online: false });
    const lines = await runDoctor(configPath);
    const output = lines.join("\n");
    expect(output).toContain("✓ OneBot forward: connected as FakeNapCat (10000)");
    expect(output).toContain(
      "✗ OneBot QQ login: offline / QQ account is offline (get_status().online=false)",
    );
    expect(process.exitCode).toBe(1);
  });

  it("fails with the probe error when get_login_info rejects", async () => {
    const { configPath } = await setupDoctor({ loginInfoFailure: "login probe failed" });
    const lines = await runDoctor(configPath);
    const output = lines.join("\n");
    expect(output).toContain("✓ OneBot forward: connected");
    expect(output).toContain("✗ OneBot QQ login: offline / login probe failed");
    expect(process.exitCode).toBe(1);
  });
});
