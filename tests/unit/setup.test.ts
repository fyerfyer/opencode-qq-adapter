import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { runRoleplayDoctor, runRoleplaySetup } from "../../packages/roleplay/src/setup.js";
import { ADMIN_USERNAME } from "../../src/admin/auth.js";
import { hashPassword, verifyPassword } from "../../src/admin/password.js";
import { loadConfig } from "../../src/config/loader.js";
import { parseEnvFile } from "../../src/config/paths.js";
import {
  installCustomAgent,
  listAgentFiles,
  renderCustomAgent,
  validateCustomAgentId,
} from "../../src/setup/agent.js";
import type { SetupError } from "../../src/setup/errors.js";
import { probeNapcatWebSocket } from "../../src/setup/napcat-probe.js";
import { installOpenCodePlugin } from "../../src/setup/plugin.js";
import type { Prompt } from "../../src/setup/prompt.js";
import { formatSetupSummary, runSetup } from "../../src/setup/wizard.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { FakeNapCatServer } from "../helpers/fake-napcat.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "qq-setup-"));
}

async function runTempSetup(overrides: Parameters<typeof runSetup>[0] = {}) {
  const dir = await tempDir();
  const configPath = join(dir, "config.yaml");
  const dataDir = join(dir, "data");
  const result = await runSetup({
    configPath,
    dataDir,
    ownerQq: "12345678",
    projects: [{ id: "demo", path: dir }],
    napcat: "skip",
    agent: "default",
    yes: true,
    service: false,
    skipPlugin: true,
    env: {
      ...process.env,
      HOME: dir,
      XDG_CONFIG_HOME: join(dir, "xdg-config"),
      XDG_DATA_HOME: join(dir, "xdg-data"),
      XDG_STATE_HOME: join(dir, "xdg-state"),
    },
    output: () => undefined,
    ...overrides,
  });
  return { dir, configPath, dataDir, result };
}

async function createAdminDatabase(dataDir: string, password: string): Promise<string> {
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, "opencode-qq.db");
  const store = new SqliteStore(path);
  try {
    const now = Date.now();
    store.admin.createUser({
      username: ADMIN_USERNAME,
      passwordHash: await hashPassword(password),
      mustChangePassword: false,
      createdAt: now,
      updatedAt: now,
    });
  } finally {
    store.close();
  }
  return path;
}

async function readAdminHash(path: string): Promise<string> {
  const store = new SqliteStore(path);
  try {
    return store.admin.getUser(ADMIN_USERNAME)?.passwordHash ?? "";
  } finally {
    store.close();
  }
}

function promptStub(overrides: Partial<Prompt> = {}): Prompt {
  return {
    ask: async (_question, defaultValue = "") => defaultValue,
    confirm: async (_question, defaultValue) => defaultValue,
    select: async (_question, options, defaultIndex = 0) => {
      const option = options[defaultIndex] ?? options[0];
      if (option === undefined) throw new Error("No options");
      return option.value;
    },
    password: async () => "",
    close: () => undefined,
    ...overrides,
  };
}

function queuedAnswers(values: string[]): () => string {
  let index = 0;
  return () => values[index++] ?? "";
}

describe("setup wizard", () => {
  it("writes a valid config and a private env file", async () => {
    const { configPath, result } = await runTempSetup();
    const envSource = await readFile(result.envPath, "utf8");
    const env = parseEnvFile(envSource);
    expect(env.NAPCAT_ACCESS_TOKEN).toBeTruthy();
    expect(env.QQ_BRIDGE_INTERNAL_TOKEN).toBeTruthy();
    expect(env.OPENCODE_QQ_ADMIN_PASSWORD).toBeUndefined();
    expect(result.adminPassword).toBeTruthy();
    expect(result.napcatMode).toBe("skip");
    const databasePath = join(result.dataDir, "opencode-qq.db");
    const storedHash = await readAdminHash(databasePath);
    expect(await verifyPassword(result.adminPassword ?? "", storedHash)).toBe(true);

    const envMode = (await stat(result.envPath)).mode & 0o777;
    expect(envMode).toBe(0o600);

    const loaded = await loadConfig(configPath, {
      checkPaths: true,
      env: { ...process.env, ...env },
    });
    expect(loaded.config.version).toBe(3);
    expect(loaded.config.projects.demo?.agent).toBeNull();
    expect(loaded.config.projects.demo).not.toHaveProperty("model");
    expect(loaded.config.chat).not.toHaveProperty("model");
    expect(loaded.config.napcat).toEqual({ data_dir: null, webui_url: null });
    expect(loaded.config.opencode).not.toHaveProperty("default_model");
    expect(loaded.config.opencode.config_dir).toBe(join(result.dataDir, "opencode"));
    expect(loaded.config.opencode.service).toEqual({
      mode: "off",
      base_url: "http://127.0.0.1:4098",
      username: "",
      password: "",
      version: ">=2.0.0 <3.0.0",
    });
    expect(loaded.config.logging.run_retention_days).toBe(90);
    expect(loaded.config.logging.approval_retention_days).toBe(30);
    expect(loaded.config.users["12345678"]?.role).toBe("owner");
    expect(loaded.config.users["12345678"]).not.toHaveProperty("write_projects");
    expect(loaded.config.projects.demo?.path).toBe(result.projects[0]?.path);
    expect(loaded.config.default_project).toBe("demo");
    expect(loaded.config.storage.database_path.startsWith(result.dataDir)).toBe(true);
    expect(loaded.config.qq.progress_ack).toBe(false);
    expect(loaded.config.projects.demo).not.toHaveProperty("setup");
    expect(loaded.config.projects.demo).not.toHaveProperty("base_branch");
    expect(loaded.config.projects.demo).not.toHaveProperty("workspace");
    expect(loaded.config.features).toEqual({ images: true, files: true, metrics: false });
    expect(loaded.config).not.toHaveProperty("workspaces");
    expect(loaded.config.admin.enabled).toBe(true);
    expect(loaded.config.admin.allow_remote).toBe(false);
    expect(result.adminUrl).toBe("http://127.0.0.1:8787/admin");
    expect(formatSetupSummary(result).join("\n")).toContain(result.adminUrl);
  });

  it("does not modify an existing admin password unless explicitly asked", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const databasePath = await createAdminDatabase(dataDir, "existing-admin-password");
    const before = await readAdminHash(databasePath);
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      yes: true,
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.adminPassword).toBeNull();
    expect(await readAdminHash(databasePath)).toBe(before);
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    expect(env.OPENCODE_QQ_ADMIN_PASSWORD).toBeUndefined();
    const summary = formatSetupSummary(result).join("\n");
    expect(summary).toContain("unchanged");
    expect(summary).toContain(`opencode-qq admin reset-password --config ${result.configPath}`);
  });

  it("updates an existing admin password when one is provided", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const databasePath = await createAdminDatabase(dataDir, "old-admin-password");
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      adminPassword: "new-admin-password",
      yes: true,
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.adminPassword).toBe("new-admin-password");
    const hash = await readAdminHash(databasePath);
    expect(await verifyPassword("new-admin-password", hash)).toBe(true);
    expect(await verifyPassword("old-admin-password", hash)).toBe(false);
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    expect(env.OPENCODE_QQ_ADMIN_PASSWORD).toBeUndefined();
    expect(formatSetupSummary(result).join("\n")).toContain("new-admin-password");
  });

  it("accepts an explicit first-run admin password", async () => {
    const { result } = await runTempSetup({ adminPassword: "explicit-admin-password" });
    expect(result.adminPassword).toBe("explicit-admin-password");
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    expect(env.OPENCODE_QQ_ADMIN_PASSWORD).toBeUndefined();
    const hash = await readAdminHash(join(result.dataDir, "opencode-qq.db"));
    expect(await verifyPassword("explicit-admin-password", hash)).toBe(true);
  });

  it("stores an admin password with spaces and hash characters in SQLite only", async () => {
    const { result } = await runTempSetup({ adminPassword: "my admin # password" });
    expect(result.adminPassword).toBe("my admin # password");
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    expect(env.OPENCODE_QQ_ADMIN_PASSWORD).toBeUndefined();
    const hash = await readAdminHash(join(result.dataDir, "opencode-qq.db"));
    expect(await verifyPassword("my admin # password", hash)).toBe(true);
  });

  it("prompts for an admin password on a fresh database", async () => {
    const dir = await tempDir();
    const passwords = queuedAnswers(["chosen-admin-password", "chosen-admin-password"]);
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      service: false,
      prompt: promptStub({ password: async () => passwords() }),
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.adminPassword).toBe("chosen-admin-password");
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    expect(env.OPENCODE_QQ_ADMIN_PASSWORD).toBeUndefined();
    const hash = await readAdminHash(join(dir, "data", "opencode-qq.db"));
    expect(await verifyPassword("chosen-admin-password", hash)).toBe(true);
  });

  it("generates an admin password when the interactive password is empty", async () => {
    const dir = await tempDir();
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      service: false,
      prompt: promptStub({ password: async () => "" }),
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.adminPassword).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    expect(env.OPENCODE_QQ_ADMIN_PASSWORD).toBeUndefined();
    const hash = await readAdminHash(join(dir, "data", "opencode-qq.db"));
    expect(await verifyPassword(result.adminPassword ?? "", hash)).toBe(true);
  });

  it("reprompts when a new admin password is too short or does not match", async () => {
    const dir = await tempDir();
    const passwords = queuedAnswers([
      "short",
      "valid-admin-password",
      "different-password",
      "valid-admin-password",
      "valid-admin-password",
    ]);
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      service: false,
      prompt: promptStub({ password: async () => passwords() }),
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.adminPassword).toBe("valid-admin-password");
  });

  it("resets an existing admin password by default in interactive setup", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const databasePath = await createAdminDatabase(dataDir, "old-admin-password");
    const passwords = queuedAnswers(["default-new-password", "default-new-password"]);
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      service: false,
      prompt: promptStub({ password: async () => passwords() }),
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.adminPassword).toBe("default-new-password");
    const hash = await readAdminHash(databasePath);
    expect(await verifyPassword("default-new-password", hash)).toBe(true);
    expect(await verifyPassword("old-admin-password", hash)).toBe(false);
  });

  it("keeps an existing admin password when the user explicitly chooses keep", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const databasePath = await createAdminDatabase(dataDir, "old-admin-password");
    const before = await readAdminHash(databasePath);
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      service: false,
      prompt: promptStub({
        select: (async <T extends string>(
          question: string,
          options: Array<{ value: T; label: string }>,
          defaultIndex = 0,
        ) => {
          if (question.startsWith("Admin password")) return "keep" as T;
          return options[defaultIndex]?.value ?? (options[0]?.value as T);
        }) as Prompt["select"],
      }),
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.adminPassword).toBeNull();
    expect(await readAdminHash(databasePath)).toBe(before);
    expect(formatSetupSummary(result).join("\n")).toContain("unchanged");
  });

  it("resets an existing admin password from the interactive prompt", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const databasePath = await createAdminDatabase(dataDir, "old-admin-password");
    const passwords = queuedAnswers(["new-admin-password", "new-admin-password"]);
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      service: false,
      prompt: promptStub({
        select: (async <T extends string>(
          question: string,
          options: Array<{ value: T; label: string }>,
          defaultIndex = 0,
        ) => {
          if (question.startsWith("Admin password")) return "reset" as T;
          return options[defaultIndex]?.value ?? (options[0]?.value as T);
        }) as Prompt["select"],
        password: async () => passwords(),
      }),
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.adminPassword).toBe("new-admin-password");
    const hash = await readAdminHash(databasePath);
    expect(await verifyPassword("new-admin-password", hash)).toBe(true);
    expect(await verifyPassword("old-admin-password", hash)).toBe(false);
  });

  it("creates a dedicated qq-code agent and selects it in config", async () => {
    const dir = await tempDir();
    const xdg = join(dir, "xdg");
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "qq-code",
      yes: true,
      skipPlugin: true,
      skipDoctor: true,
      env: { ...process.env, XDG_CONFIG_HOME: xdg },
      output: () => undefined,
    });
    expect(result.agentId).toBe("qq-code");
    expect(result.agentPath).toBe(join(result.dataDir, "opencode", "agents", "qq-code.md"));
    expect(await readFile(result.agentPath ?? "", "utf8")).toContain("QQ remote coding agent");
    expect(result.openCodeConfigDir).toBe(join(result.dataDir, "opencode"));
    expect(
      await import("node:fs").then(({ existsSync }) => existsSync(join(xdg, "opencode"))),
    ).toBe(false);
    const config = await readFile(join(dir, "config.yaml"), "utf8");
    expect(config).toContain("default_agent: qq-code");
    expect(config).not.toContain("default_model");
    expect(config).not.toContain("manage_lifecycle");
  });

  it("selects per-project agents non-interactively and rejects invalid IDs", async () => {
    const dir = await tempDir();
    const second = await tempDir();
    const { configPath, result } = await runTempSetup({
      projects: [
        { id: "demo", path: dir },
        { id: "blog", path: second },
      ],
      projectAgents: { demo: "review" },
      env: { ...process.env, XDG_CONFIG_HOME: join(dir, "xdg") },
    });
    expect(result.projects).toEqual([
      expect.objectContaining({ id: "demo", agent: "review" }),
      expect.objectContaining({ id: "blog", agent: null }),
    ]);
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    const loaded = await loadConfig(configPath, {
      checkPaths: true,
      env: { ...process.env, ...env },
    });
    expect(loaded.config.projects.demo?.agent).toBe("review");
    expect(loaded.config.projects.blog?.agent).toBeNull();

    const invalidDir = await tempDir();
    await expect(
      runSetup({
        configPath: join(invalidDir, "config.yaml"),
        dataDir: join(invalidDir, "data"),
        ownerQq: "12345678",
        projects: [{ id: "demo", path: invalidDir }],
        projectAgents: { demo: "bad id!" },
        napcat: "skip",
        agent: "default",
        yes: true,
        skipPlugin: true,
        skipDoctor: true,
        env: { ...process.env, XDG_CONFIG_HOME: join(invalidDir, "xdg") },
        output: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "invalid" } satisfies Partial<SetupError>);
  });

  it("prompts for a project agent and creates a custom agent file interactively", async () => {
    const dir = await tempDir();
    const xdg = join(dir, "xdg");
    const customId = "demo-agent";
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      adminPassword: "custom-admin-password",
      service: false,
      prompt: promptStub({
        select: (async <T extends string>(
          question: string,
          options: Array<{ value: T; label: string }>,
          defaultIndex = 0,
        ) => {
          if (question.startsWith("Agent for project")) return "create" as T;
          return options[defaultIndex]?.value ?? (options[0]?.value as T);
        }) as Prompt["select"],
        ask: async (question, defaultValue = "") =>
          question.startsWith("New agent ID") ? customId : defaultValue,
      }),
      skipPlugin: true,
      skipDoctor: true,
      env: { ...process.env, XDG_CONFIG_HOME: xdg },
      output: () => undefined,
    });
    expect(result.projects[0]?.agent).toBe(customId);
    const profileDir = join(result.dataDir, "opencode");
    const agentPath = join(profileDir, "agents", `${customId}.md`);
    const agentContent = await readFile(agentPath, "utf8");
    expect(agentContent).toContain(`Custom agent ${customId}`);
    expect(agentContent).toContain("mode: primary");
    expect(listAgentFiles(profileDir)).toContain(customId);
    expect(
      await import("node:fs").then(({ existsSync }) => existsSync(join(xdg, "opencode"))),
    ).toBe(false);
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    const loaded = await loadConfig(result.configPath, {
      checkPaths: true,
      env: { ...process.env, ...env },
    });
    expect(loaded.config.projects.demo?.agent).toBe(customId);
  });

  it("lets interactive setup choose an existing agent file for a project", async () => {
    const dir = await tempDir();
    const xdg = join(dir, "xdg");
    const openCodeDir = join(dir, "data", "opencode");
    await mkdir(join(openCodeDir, "agents"), { recursive: true });
    await writeFile(
      join(openCodeDir, "agents", "review.md"),
      "---\ndescription: Review\nmode: primary\n---\n\nReview carefully.\n",
      "utf8",
    );
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      adminPassword: "custom-admin-password",
      service: false,
      prompt: promptStub({
        select: (async <T extends string>(
          question: string,
          options: Array<{ value: T; label: string }>,
          defaultIndex = 0,
        ) => {
          if (question.startsWith("Agent for project")) return "existing" as T;
          if (question.includes("Existing agent")) {
            expect(options.map((option) => option.value)).toContain("review");
            return options[0]?.value as T;
          }
          return options[defaultIndex]?.value ?? (options[0]?.value as T);
        }) as Prompt["select"],
      }),
      skipPlugin: true,
      skipDoctor: true,
      env: { ...process.env, XDG_CONFIG_HOME: xdg },
      output: () => undefined,
    });
    expect(result.projects[0]?.agent).toBe("review");
  });

  it("renders custom agents and protects plugin-managed agent files", async () => {
    expect(renderCustomAgent("my-agent")).toContain("description: Custom agent my-agent");
    expect(() => validateCustomAgentId("../evil")).toThrow();
    const dir = await tempDir();
    const openCodeConfigDir = join(dir, "opencode");
    const agentsDir = join(openCodeConfigDir, "agents");
    await mkdir(agentsDir, { recursive: true });
    const managedPath = join(agentsDir, "managed.md");
    await writeFile(
      managedPath,
      "---\n# managed by @opencode-qq/roleplay; version: 0.1.0\ndescription: RP\n---\n\nBody\n",
      "utf8",
    );
    expect(() => installCustomAgent(openCodeConfigDir, "managed")).toThrow(/managed by/);
    const forced = installCustomAgent(openCodeConfigDir, "managed", { force: true });
    expect(forced.warnings.join("\n")).toContain("Backed up existing agent");
    expect(await readFile(managedPath, "utf8")).toContain("Custom agent managed");
    const existingPath = join(agentsDir, "plain.md");
    await writeFile(existingPath, "old content\n", "utf8");
    const plain = installCustomAgent(openCodeConfigDir, "plain");
    expect(plain.warnings.join("\n")).toContain("Backed up existing agent");
    expect(await readFile(existingPath, "utf8")).toContain("Custom agent plain");
  });

  it("puts config and .env inside an explicit --data-dir when --config is omitted", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "qq-root");
    const result = await runSetup({
      dataDir,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      agent: "default",
      yes: true,
      service: false,
      skipPlugin: true,
      skipDoctor: true,
      env: {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: join(dir, "xdg-config"),
        XDG_DATA_HOME: join(dir, "xdg-data"),
      },
      output: () => undefined,
    });
    expect(result.configPath).toBe(join(dataDir, "config.yaml"));
    expect(result.envPath).toBe(join(dataDir, ".env"));
    expect(result.openCodeConfigDir).toBe(join(dataDir, "opencode"));
    expect((await stat(join(dataDir, "config.yaml"))).isFile()).toBe(true);
    expect((await stat(join(dataDir, ".env"))).isFile()).toBe(true);
    const summary = formatSetupSummary(result).join("\n");
    expect(summary).toContain(result.openCodeConfigDir);
    expect(summary).toContain("OPENCODE_CONFIG_DIR=");
    expect(summary).toContain("opencode serve --hostname 127.0.0.1 --port 4098");
  });

  it("accepts explicit OpenCode profile and port options and installs plugin there", async () => {
    const dir = await tempDir();
    const profile = join(dir, "custom-profile");
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      openCodeConfigDir: profile,
      openCodePort: 4198,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      agent: "qq-code",
      yes: true,
      service: false,
      skipPlugin: false,
      skipDoctor: true,
      env: {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: join(dir, "xdg-config"),
        XDG_DATA_HOME: join(dir, "xdg-data"),
      },
      output: () => undefined,
    });
    expect(result.openCodeConfigDir).toBe(profile);
    expect(result.openCodeUrl).toBe("http://127.0.0.1:4198");
    expect(result.agentPath).toBe(join(profile, "agents", "qq-code.md"));
    expect(result.pluginPath).toBe(join(profile, "plugins", "opencode-qq-plugin.ts"));
    expect(result.bridgeConfigPath).toBe(join(profile, "qq-bridge.json"));
    expect(formatSetupSummary(result).join("\n")).toContain("--port 4198");
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    const loaded = await loadConfig(result.configPath, {
      checkPaths: true,
      env: { ...process.env, ...env },
    });
    expect(loaded.config.opencode.config_dir).toBe(profile);
    expect(loaded.config.opencode.service.base_url).toBe("http://127.0.0.1:4198");
  });

  it("prompts for the OpenCode profile directory in interactive setup", async () => {
    const dir = await tempDir();
    const profile = join(dir, "interactive-profile");
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      adminPassword: "custom-admin-password",
      service: false,
      prompt: promptStub({
        ask: async (question, defaultValue = "") =>
          question.startsWith("OpenCode config directory") ? profile : defaultValue,
      }),
      skipPlugin: true,
      skipDoctor: true,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: join(dir, "xdg"),
        XDG_DATA_HOME: join(dir, "xdg-data"),
      },
      output: () => undefined,
    });
    expect(result.openCodeConfigDir).toBe(profile);
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    const loaded = await loadConfig(result.configPath, {
      checkPaths: true,
      env: { ...process.env, ...env },
    });
    expect(loaded.config.opencode.config_dir).toBe(profile);
  });

  it("creates a missing project directory", async () => {
    const dir = await tempDir();
    const projectPath = join(dir, "new-project");
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "new", path: projectPath }],
      napcat: "skip",
      agent: "default",
      yes: true,
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect((await stat(projectPath)).isDirectory()).toBe(true);
    expect(result.projects[0]?.path).toBe(projectPath);
  });

  it("refuses to overwrite an existing config without --force", async () => {
    const dir = await tempDir();
    const configPath = join(dir, "config.yaml");
    await writeFile(configPath, "version: 3\n");
    await expect(
      runSetup({
        configPath,
        dataDir: join(dir, "data"),
        ownerQq: "12345678",
        projects: [{ id: "demo", path: dir }],
        napcat: "skip",
        agent: "default",
        yes: true,
        skipPlugin: true,
        output: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "exists" } satisfies Partial<SetupError>);
  });

  it("backs up an existing config when --force is used", async () => {
    const { dir, configPath } = await runTempSetup();
    await writeFile(configPath, "version: 3\n# old\n");
    const result = await runSetup({
      configPath,
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "skip",
      agent: "default",
      yes: true,
      force: true,
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.configPath).toBe(configPath);
    const files = await readdir(dir);
    expect(files.some((file) => file.startsWith("config.yaml.bak."))).toBe(true);
    expect(await readFile(configPath, "utf8")).toContain("Generated by");
  });

  it("installs the plugin and writes a private bridge config", async () => {
    const dir = await tempDir();
    const result = installOpenCodePlugin({
      openCodeConfigDir: join(dir, "opencode"),
      bridgeUrl: "http://127.0.0.1:8787",
      token: "test-token",
    });
    expect(await readFile(result.pluginPath, "utf8")).toContain("qq_send_image");
    const mode = (await stat(result.bridgeConfigPath)).mode & 0o777;
    expect(mode).toBe(0o600);
    const config = JSON.parse(await readFile(result.bridgeConfigPath, "utf8")) as {
      url: string;
      token: string;
    };
    expect(config).toEqual({ url: "http://127.0.0.1:8787", token: "test-token" });
  });

  it("adds a roleplay project, plugin and persona directory through the roleplay CLI setup", async () => {
    const { configPath, dataDir, result: setup } = await runTempSetup();
    const personasDir = join(dataDir, "plugins", "roleplay", "personas");
    const result = await runRoleplaySetup({
      configPath,
      projectId: "roleplay",
      personasDir,
      pluginPath: fileURLToPath(new URL("../../packages/roleplay", import.meta.url)),
      fallbackProject: "demo",
    });
    expect(result).toMatchObject({
      projectId: "roleplay",
      personasDir,
      fallbackProject: "demo",
    });
    expect((await stat(personasDir)).isDirectory()).toBe(true);
    const env = parseEnvFile(await readFile(setup.envPath, "utf8"));
    const loaded = await loadConfig(configPath, {
      checkPaths: true,
      env: { ...process.env, ...env },
    });
    expect(loaded.config.projects.roleplay).toMatchObject({
      path: personasDir,
      hidden: true,
      managed_by: "roleplay",
      agent: "qq-code",
    });
    expect(loaded.config.projects.roleplay).not.toHaveProperty("model");
    expect(loaded.config.plugins.roleplay?.path).toContain("packages/roleplay");
    expect(loaded.config.plugins.roleplay?.options).toMatchObject({
      project_id: "roleplay",
      personas_dir: personasDir,
      fallback_project: "demo",
    });
    expect(loaded.config.plugins.roleplay?.options).not.toHaveProperty("agent");
    expect(loaded.config.plugins.roleplay?.options).not.toHaveProperty("model");
    expect(await readFile(configPath, "utf8")).not.toContain("install_agent");
    expect(loaded.config.security.allowed_roots.some((root) => root === dataDir)).toBe(true);
    const doctor = await runRoleplayDoctor({ configPath });
    expect(doctor.checks.find((check) => check.id === "project")?.ok).toBe(true);
    expect(doctor.checks.find((check) => check.id === "personas_path")?.ok).toBe(true);
  });

  it("roleplay doctor resolves the Agent check from opencode.config_dir", async () => {
    const { configPath, dataDir } = await runTempSetup({ agent: "qq-code" });
    const doctor = await runRoleplayDoctor({ configPath });
    const agentCheck = doctor.checks.find((check) => check.id === "agent");
    expect(agentCheck).toMatchObject({
      ok: true,
      detail: join(dataDir, "opencode", "agents", "qq-code.md"),
    });
  });

  it("keeps an empty allowed_roots list non-restrictive when adding roleplay", async () => {
    const { configPath, dataDir, result: setup } = await runTempSetup();
    const doc = parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    const security = doc.security as Record<string, unknown>;
    security.allowed_roots = [];
    await writeFile(configPath, stringify(doc), "utf8");
    const personasDir = join(dataDir, "plugins", "roleplay", "personas");
    await runRoleplaySetup({
      configPath,
      personasDir,
      pluginPath: fileURLToPath(new URL("../../packages/roleplay", import.meta.url)),
    });
    const env = parseEnvFile(await readFile(setup.envPath, "utf8"));
    const loaded = await loadConfig(configPath, {
      checkPaths: true,
      env: { ...process.env, ...env },
    });
    expect(loaded.config.security.allowed_roots).toEqual([]);
  });

  it("merges roleplay into an existing config without dropping comments or custom projects", async () => {
    const { dir, configPath, dataDir } = await runTempSetup();
    const customPath = join(dir, "custom-project");
    await mkdir(customPath, { recursive: true });
    const doc = parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    const projects = doc.projects as Record<string, unknown>;
    projects.custom = {
      path: customPath,
      agent: null,
    };
    await writeFile(configPath, `${stringify(doc)}# keep-this-comment\n`, "utf8");

    const personasDir = join(dataDir, "plugins", "roleplay", "personas");
    const result = await runRoleplaySetup({
      configPath,
      personasDir,
      pluginPath: fileURLToPath(new URL("../../packages/roleplay", import.meta.url)),
    });
    expect(result.changed).toBe(true);
    const merged = await readFile(configPath, "utf8");
    expect(merged).toContain("# keep-this-comment");
    expect(merged).toContain("custom:");
    expect(merged).toContain("roleplay:");
    const files = await readdir(dir);
    expect(files.some((file) => file.startsWith("config.yaml.bak."))).toBe(true);
  });

  it("uses a newly entered NapCat token when reconfiguring an existing env", async () => {
    const { dir, configPath, dataDir } = await runTempSetup({
      napcat: "existing",
      napcatUrl: "ws://127.0.0.1:3001",
      napcatToken: "old-token",
    });
    const result = await runSetup({
      configPath,
      dataDir,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "existing",
      napcatUrl: "ws://127.0.0.1:3001",
      napcatToken: "new-token",
      agent: "default",
      yes: true,
      reconfigure: true,
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(result.napcatAccessToken).toBe("new-token");
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    expect(env.NAPCAT_ACCESS_TOKEN).toBe("new-token");
  });

  it("writes napcat data_dir and webui_url when setting up NapCat with Docker", async () => {
    const dir = await tempDir();
    const configPath = join(dir, "config.yaml");
    const dataDir = join(dir, "data");
    const runner = {
      async run(command: string, args: string[]) {
        if (command === "docker" && args[0] === "compose" && args[1] === "version") {
          return { stdout: "Docker Compose version v2", stderr: "" };
        }
        if (command === "docker" && args[0] === "ps") {
          return { stdout: "", stderr: "" };
        }
        if (args.includes("up")) {
          await mkdir(join(dataDir, "napcat", "config"), { recursive: true });
          await writeFile(join(dataDir, "napcat", "config", "napcat.json"), "{}");
          await writeFile(join(dataDir, "napcat", "config", "onebot11.json"), "{}\n");
        }
        return { stdout: "", stderr: "" };
      },
    };
    const result = await runSetup({
      configPath,
      dataDir,
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "docker",
      wsPort: 3001,
      webuiPort: 6200,
      agent: "default",
      yes: true,
      service: false,
      skipPlugin: true,
      skipDoctor: true,
      runner,
      sleep: async () => undefined,
      portAvailable: async () => true,
      output: () => undefined,
    });
    expect(result.napcatMode).toBe("docker");
    expect(result.napcatStarted).toBe(true);
    const env = parseEnvFile(await readFile(result.envPath, "utf8"));
    const loaded = await loadConfig(configPath, {
      checkPaths: false,
      env: { ...process.env, ...env },
    });
    expect(loaded.config.napcat).toEqual({
      data_dir: join(dataDir, "napcat"),
      webui_url: "http://127.0.0.1:6200",
    });
    const compose = await readFile(join(dirname(configPath), "napcat-compose.yaml"), "utf8");
    expect(compose).toContain(`${join(dataDir, "napcat", "cache")}:/app/napcat/cache`);
  });

  it("defaults to the existing NapCat when .env already has a connection", async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, ".env"),
      "# existing\nNAPCAT_WS_URL=ws://127.0.0.1:3001\nNAPCAT_ACCESS_TOKEN=existing-token\n",
      { mode: 0o600 },
    );
    let choices: string[] = [];
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      agent: "default",
      service: false,
      prompt: promptStub({
        select: (async <T extends string>(
          question: string,
          options: Array<{ value: T; label: string }>,
          defaultIndex = 0,
        ) => {
          if (question === "NapCat setup:") choices = options.map((option) => option.label);
          return options[defaultIndex]?.value ?? options[0]?.value;
        }) as Prompt["select"],
        password: async () => "",
      }),
      probeNapcat: async () => ({ ok: true, code: "ok" }),
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(choices[0]).toContain("existing NapCat");
    expect(result.napcatMode).toBe("existing");
    expect(result.napcatAccessToken).toBe("existing-token");
  });

  it("shows both source and installed start commands in the summary", async () => {
    const { result } = await runTempSetup();
    const summary = formatSetupSummary(result).join("\n");
    expect(summary).toContain("pnpm start");
    expect(summary).toContain(`opencode-qq start --config ${result.configPath}`);
    expect(summary).toContain(`opencode-qq service install --config ${result.configPath}`);
  });

  it("installs the systemd bridge service when requested and reports it in the summary", async () => {
    let installerInput: { configPath: string; unitDir?: string } | null = null;
    const { result } = await runTempSetup({
      service: true,
      serviceInstaller: async ({ configPath, unitDir }) => {
        installerInput = { configPath, ...(unitDir !== undefined ? { unitDir } : {}) };
        return {
          unitPath: join(dirname(configPath), "systemd", "user", "opencode-qq.service"),
          warnings: ["linger not enabled"],
        };
      },
    });
    expect(installerInput?.configPath).toBe(result.configPath);
    expect(result.serviceInstalled).toBe(true);
    expect(result.serviceUnitPath).toContain("opencode-qq.service");
    expect(result.warnings).toContain("linger not enabled");
    const summary = formatSetupSummary(result).join("\n");
    expect(summary).toContain("systemd user service installed and started");
    expect(summary).toContain(result.serviceUnitPath ?? "");
  });

  it("continues setup with a warning when systemd service installation fails", async () => {
    const { result } = await runTempSetup({
      service: true,
      serviceInstaller: async () => {
        throw new Error("systemctl --user unavailable");
      },
    });
    expect(result.serviceInstalled).toBe(false);
    expect(result.serviceUnitPath).toBeNull();
    expect(result.warnings.join("\n")).toContain("systemctl --user unavailable");
    const summary = formatSetupSummary(result).join("\n");
    expect(summary).toContain("opencode-qq service install");
  });

  it("detects a valid and an invalid NapCat access token", async () => {
    const server = new FakeNapCatServer();
    await server.start("probe-token");
    try {
      await expect(probeNapcatWebSocket(server.url, "probe-token")).resolves.toMatchObject({
        ok: true,
      });
      const invalid = await probeNapcatWebSocket(server.url, "wrong-token");
      expect(invalid.ok).toBe(false);
      expect(invalid.code).toBe("token_rejected");
      expect(invalid.error).toContain("401");
    } finally {
      await server.stop();
    }
  });

  it("warns when the existing NapCat token probe fails", async () => {
    const { result } = await runTempSetup({
      napcat: "existing",
      napcatUrl: "ws://127.0.0.1:3001",
      napcatToken: "stale-token",
      probeNapcat: async () => ({
        ok: false,
        code: "token_rejected",
        error: "NapCat rejected the token (HTTP 401)",
      }),
    });
    expect(result.warnings.join("\n")).toContain("HTTP 401");
    expect(result.napcatAccessToken).toBe("stale-token");
  });

  it("continues without retrying when NapCat is not accepting connections", async () => {
    const dir = await tempDir();
    const lines: string[] = [];
    let confirmCalls = 0;
    const passwords = queuedAnswers(["", "admin-password-123", "admin-password-123"]);
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "existing",
      napcatUrl: "ws://127.0.0.1:3001",
      napcatToken: "unavailable-token",
      agent: "default",
      service: false,
      prompt: promptStub({
        password: async () => passwords(),
        confirm: async () => {
          confirmCalls += 1;
          return true;
        },
      }),
      probeNapcat: async () => ({
        ok: false,
        code: "unavailable",
        error: "socket hang up",
      }),
      skipPlugin: true,
      skipDoctor: true,
      output: (line) => lines.push(line),
    });
    expect(confirmCalls).toBe(0);
    expect(result.warnings.join("\n")).toContain("socket hang up");
    expect(lines.join("\n")).toContain("Setup will continue");
  });

  it("lets the user retry the NapCat URL and token after a failed probe", async () => {
    const dir = await tempDir();
    const answers = queuedAnswers([
      "ws://127.0.0.1:3002",
      "bad-token",
      "ws://127.0.0.1:3003",
      "good-token",
    ]);
    const probes: string[] = [];
    const result = await runSetup({
      configPath: join(dir, "config.yaml"),
      dataDir: join(dir, "data"),
      ownerQq: "12345678",
      projects: [{ id: "demo", path: dir }],
      napcat: "existing",
      agent: "default",
      service: false,
      prompt: promptStub({
        ask: async (_question, defaultValue = "") => answers() || defaultValue,
        password: async () => answers(),
        confirm: async () => true,
      }),
      probeNapcat: async (_url, token) => {
        probes.push(token);
        return probes.length === 1
          ? {
              ok: false,
              code: "token_rejected" as const,
              error: "NapCat rejected the token (HTTP 401)",
            }
          : { ok: true, code: "ok" as const };
      },
      skipPlugin: true,
      skipDoctor: true,
      output: () => undefined,
    });
    expect(probes).toEqual(["bad-token", "good-token"]);
    expect(result.napcatUrl).toBe("ws://127.0.0.1:3003");
    expect(result.napcatAccessToken).toBe("good-token");
  });
});
