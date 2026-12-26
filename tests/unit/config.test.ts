import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHAT_PROJECT_ID } from "../../src/chat/project.js";
import { ConfigError, loadConfig } from "../../src/config/loader.js";

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "qq-config-"));
  await mkdir(join(root, "project"), { recursive: true });
  return root;
}

async function writeConfig(root: string, contents: string): Promise<string> {
  const path = join(root, "config.yaml");
  await writeFile(path, contents, "utf8");
  return path;
}

describe("config loader", () => {
  it("loads defaults and resolves relative project paths", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: test-token
users:
  "10001":
    role: owner
projects:
  demo:
    path: ./project
default_project: demo
`,
    );
    const loaded = await loadConfig(path, { env: {}, checkPaths: true });
    expect(loaded.config.version).toBe(3);
    expect(loaded.config.projects.demo?.path).toBe(join(root, "project"));
    expect(loaded.config.onebot.url).toBe("ws://127.0.0.1:3001");
    expect(loaded.config.onebot.reconnect.enabled).toBe(true);
    expect(loaded.config.security.max_queued_prompts).toBe(3);
    expect(loaded.config.opencode.service.mode).toBe("external");
    expect(loaded.config.napcat).toEqual({ data_dir: null, webui_url: null });
    expect(loaded.warnings.some((warning) => warning.includes("self_id"))).toBe(false);
  });

  it("resolves napcat.data_dir relative to the config file and validates webui_url", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
napcat:
  data_dir: ./napcat-data
  webui_url: http://127.0.0.1:6099
projects:
  demo:
    path: ./project
`,
    );
    const loaded = await loadConfig(path, { env: {} });
    expect(loaded.config.napcat).toEqual({
      data_dir: join(root, "napcat-data"),
      webui_url: "http://127.0.0.1:6099",
    });

    const invalid = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
napcat:
  webui_url: ws://127.0.0.1:6099
projects:
  demo:
    path: ./project
`,
    );
    await expect(loadConfig(invalid, { env: {} })).rejects.toMatchObject({ code: "schema" });
  });

  it("resolves opencode.config_dir relative to the config file and warns with external mode", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
opencode:
  config_dir: ./qq-opencode
  service:
    mode: external
projects:
  demo:
    path: ./project
`,
    );
    const loaded = await loadConfig(path, { env: {}, checkPaths: false });
    expect(loaded.config.opencode.config_dir).toBe(join(root, "qq-opencode"));
    expect(loaded.warnings.some((warning) => warning.includes("opencode.config_dir"))).toBe(true);

    const defaulted = await loadConfig(
      await writeConfig(
        root,
        `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
projects:
  demo:
    path: ./project
`,
      ),
      { env: {}, checkPaths: false },
    );
    expect(defaulted.config.opencode.config_dir).toBeNull();
    expect(defaulted.warnings.some((warning) => warning.includes("opencode.config_dir"))).toBe(
      false,
    );
  });

  it("parses optional triggers with per-scope defaults", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
triggers:
  group:
    keywords: ["小助手"]
    cooldown_ms: 120000
    max_per_hour: 20
projects:
  demo:
    path: ./project
`,
    );
    const loaded = await loadConfig(path, { env: {} });
    expect(loaded.config.triggers?.group).toEqual({
      mention: true,
      reply_to_bot: true,
      keywords: ["小助手"],
      cooldown_ms: 120000,
      max_per_hour: 20,
    });
    expect(loaded.config.triggers?.private).toEqual({
      mention: true,
      reply_to_bot: true,
      keywords: [],
      cooldown_ms: 0,
      max_per_hour: null,
    });
    expect(loaded.config.qq.outbound_max_attempts).toBe(3);
    expect(loaded.config.qq.outbound_retry_delay_ms).toBe(500);
  });

  it("trims and dedupes trigger keywords while rejecting blank keywords", async () => {
    const root = await workspace();
    const base = `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
projects:
  demo:
    path: ./project
`;
    const path = await writeConfig(
      root,
      `${base}triggers:
  group:
    keywords: [" 小助手 ", "小助手", "Bot", "Bot"]
`,
    );
    const loaded = await loadConfig(path, { env: {} });
    expect(loaded.config.triggers?.group.keywords).toEqual(["小助手", "Bot"]);

    const blank = await writeConfig(
      root,
      `${base}triggers:
  group:
    keywords: ["   "]
`,
    );
    await expect(loadConfig(blank, { env: {} })).rejects.toMatchObject({ code: "schema" });
  });

  it("parses the checked-in example config without removed fields", async () => {
    const path = fileURLToPath(new URL("../../config/config.example.yaml", import.meta.url));
    const loaded = await loadConfig(path, { env: {}, checkPaths: false });
    expect(loaded.config.version).toBe(3);
    expect(loaded.config.projects.demo).not.toHaveProperty("workspace");
    expect(loaded.config.projects.demo).not.toHaveProperty("model");
    expect(loaded.config.chat).not.toHaveProperty("model");
    expect(loaded.config.opencode).not.toHaveProperty("default_model");
    expect(loaded.config.opencode.service).not.toHaveProperty("command");
    expect(loaded.config.opencode.service).not.toHaveProperty("manage_lifecycle");
    expect(loaded.config.logging.run_retention_days).toBe(90);
    expect(loaded.config.logging.approval_retention_days).toBe(30);
    expect(loaded.config.features).toEqual({ images: true, files: true, metrics: false });
    expect(loaded.config.opencode.max_concurrent_runs).toBe(2);
    expect(loaded.warnings.some((warning) => warning.includes("已移除"))).toBe(false);
  });

  it("migrates v2 configs by dropping removed model and service fields with warnings", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 2
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
users:
  "10001":
    role: owner
    projects: ["*"]
projects:
  demo:
    path: ./project
    agent: qq-code
    model: fake/model-a
chat:
  enabled: true
  agent: qq-code
  model: fake/model-b
opencode:
  default_agent: qq-code
  default_model: fake/model-c
  service:
    mode: ensure
    command: ["opencode", "serve", "--service"]
    manage_lifecycle: true
`,
    );
    const loaded = await loadConfig(path, { env: {}, checkPaths: false });
    expect(loaded.config.version).toBe(3);
    expect(loaded.config.projects.demo?.agent).toBe("qq-code");
    expect(loaded.config.projects.demo).not.toHaveProperty("model");
    expect(loaded.config.chat.agent).toBe("qq-code");
    expect(loaded.config.chat).not.toHaveProperty("model");
    expect(loaded.config.opencode.default_agent).toBe("qq-code");
    expect(loaded.config.opencode).not.toHaveProperty("default_model");
    expect(loaded.config.opencode.service).toEqual({
      mode: "external",
      base_url: null,
      username: "",
      password: "",
      version: ">=2.0.0 <3.0.0",
    });
    const warnings = loaded.warnings.join("\n");
    expect(warnings).toContain("projects.demo.model");
    expect(warnings).toContain("chat.model");
    expect(warnings).toContain("opencode.default_model");
    expect(warnings).toContain("opencode.service.command");
    expect(warnings).toContain("opencode.service.manage_lifecycle");
    expect(warnings).toContain('"ensure"');
    expect(warnings).toContain("已移除");
  });

  it("rejects removed model and service fields in v3 configs", async () => {
    const root = await workspace();
    const base = `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
projects:
  demo:
    path: ./project
`;
    const cases = [
      `${base}    model: fake/model-a\n`,
      `${base}chat:\n  model: fake/model-a\n`,
      `${base}opencode:\n  default_model: fake/model-a\n`,
      `${base}opencode:\n  service:\n    command: ["opencode"]\n`,
      `${base}opencode:\n  service:\n    manage_lifecycle: true\n`,
      `${base}opencode:\n  service:\n    mode: ensure\n`,
    ];
    for (const content of cases) {
      const path = await writeConfig(root, content);
      await expect(loadConfig(path, { env: {}, checkPaths: false })).rejects.toMatchObject({
        code: "schema",
      });
    }
  });

  it("rejects removed configuration fields instead of migrating them", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
users:
  "10001":
    role: owner
    projects: ["*"]
    write_projects: ["*"]
projects:
  demo:
    path: ./project
    workspace: shared
workspaces:
  lock_lease_ms: 120000
security:
  shell_rules:
    - pattern: "sudo *"
      effect: deny
  admin_2fa:
    enabled: false
chat:
  allow_web: true
`,
    );
    await expect(loadConfig(path, { env: {}, checkPaths: false })).rejects.toMatchObject({
      code: "schema",
    });
  });

  it("expands a leading tilde in project paths", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
users: {}
projects:
  demo:
    path: ~/qq-test-project
`,
    );
    const loaded = await loadConfig(path, { env: {}, checkPaths: false });
    expect(loaded.config.projects.demo?.path).toBe(join(homedir(), "qq-test-project"));
  });

  it("reports missing environment variables", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: \${MISSING_ONEBOT_TOKEN}
users: {}
projects: {}
`,
    );
    await expect(loadConfig(path, { env: {} })).rejects.toMatchObject({
      name: "ConfigError",
      code: "env",
    });
    try {
      await loadConfig(path, { env: {} });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).details).toContain(`$${"{MISSING_ONEBOT_TOKEN}"}`);
    }
  });

  it("rejects unknown fields", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
  typo_field: true
`,
    );
    await expect(loadConfig(path, { env: {} })).rejects.toMatchObject({ code: "schema" });
  });

  it("treats empty commented YAML sections as empty objects", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
users:
projects:
logging:
features:
`,
    );
    const loaded = await loadConfig(path, { env: {} });
    expect(loaded.config.users).toEqual({});
    expect(loaded.config.projects[CHAT_PROJECT_ID]).toMatchObject({
      hidden: true,
    });
  });

  it("rejects a default project that does not exist", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
default_project: nope
projects:
  demo:
    path: ./project
`,
    );
    await expect(loadConfig(path, { env: {}, checkPaths: false })).rejects.toMatchObject({
      code: "semantic",
    });
  });

  it("rejects missing project directories when checking paths", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
projects:
  demo:
    path: ./does-not-exist
`,
    );
    await expect(loadConfig(path, { env: {}, checkPaths: true })).rejects.toMatchObject({
      code: "semantic",
    });
  });

  it("rejects an invalid OpenCode version range", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
opencode:
  service:
    version: not-a-range
projects:
  demo:
    path: ./project
`,
    );
    await expect(loadConfig(path, { env: {}, checkPaths: true })).rejects.toMatchObject({
      code: "semantic",
    });
  });

  it("rejects projects outside security.allowed_roots", async () => {
    const root = await workspace();
    const outside = await mkdtemp(join(tmpdir(), "qq-outside-"));
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
security:
  allowed_roots: [./project]
projects:
  demo:
    path: ${outside}
`,
    );
    await expect(loadConfig(path, { env: {}, checkPaths: false })).rejects.toMatchObject({
      code: "semantic",
    });
  });

  it("resolves local plugin paths and the plugin data directory", async () => {
    const root = await workspace();
    await mkdir(join(root, "my-plugin"), { recursive: true });
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
projects:
  demo:
    path: ./project
plugins:
  my-plugin:
    path: ./my-plugin
    options:
      greeting: hi
storage:
  plugins_dir: ./plugin-data
`,
    );
    const loaded = await loadConfig(path, { env: {}, checkPaths: true });
    expect(loaded.config.plugins["my-plugin"]?.path).toBe(join(root, "my-plugin"));
    expect(loaded.config.plugins["my-plugin"]?.options).toEqual({ greeting: "hi" });
    expect(loaded.config.storage.plugins_dir).toBe(join(root, "plugin-data"));
  });

  it("rejects malformed plugin entries", async () => {
    const root = await workspace();
    const base = `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
projects:
  demo:
    path: ./project
`;
    const both = await writeConfig(
      root,
      `${base}plugins:
  my-plugin:
    package: "@scope/plugin"
    path: ./my-plugin
`,
    );
    await expect(loadConfig(both, { env: {} })).rejects.toMatchObject({ code: "schema" });

    const neither = await writeConfig(
      root,
      `${base}plugins:
  my-plugin:
    options: {}
`,
    );
    await expect(loadConfig(neither, { env: {} })).rejects.toMatchObject({ code: "schema" });

    const badId = await writeConfig(
      root,
      `${base}plugins:
  MyPlugin:
    package: "@scope/plugin"
`,
    );
    await expect(loadConfig(badId, { env: {} })).rejects.toMatchObject({ code: "schema" });
  });

  it("reports a missing local plugin path during path validation", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
projects:
  demo:
    path: ./project
plugins:
  missing-plugin:
    path: ./does-not-exist
`,
    );
    await expect(loadConfig(path, { env: {}, checkPaths: true })).rejects.toMatchObject({
      code: "semantic",
    });
  });

  it("rejects the old config version and loads optional group policy defaults", async () => {
    const root = await workspace();
    const oldVersion = await writeConfig(
      root,
      `
version: 1
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
projects:
  demo:
    path: ./project
`,
    );
    await expect(loadConfig(oldVersion, { env: {} })).rejects.toMatchObject({ code: "schema" });

    const groups = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
groups:
  "20001":
    enabled: true
projects:
  demo:
    path: ./project
`,
    );
    const loaded = await loadConfig(groups, { env: {} });
    expect(loaded.config.groups["20001"]).toMatchObject({
      enabled: true,
      allowed_users: ["*"],
    });
    expect(loaded.config.triggers).toBeUndefined();
  });

  it("rejects legacy write_projects and validates user projects", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
users:
  "10001":
    role: owner
    projects: ["*"]
    write_projects: [demo]
projects:
  demo:
    path: ./project
`,
    );
    await expect(loadConfig(path, { env: {}, checkPaths: false })).rejects.toMatchObject({
      code: "schema",
    });

    const invalid = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
users:
  "10001":
    role: member
    projects: [missing]
projects:
  demo:
    path: ./project
`,
    );
    await expect(loadConfig(invalid, { env: {}, checkPaths: false })).rejects.toMatchObject({
      code: "semantic",
    });
  });

  it("rejects a hidden default project", async () => {
    const root = await workspace();
    const path = await writeConfig(
      root,
      `
version: 3
onebot:
  url: ws://127.0.0.1:3001
  access_token: token
default_project: roleplay
projects:
  roleplay:
    path: ./project
    hidden: true
`,
    );
    await expect(loadConfig(path, { env: {}, checkPaths: false })).rejects.toMatchObject({
      code: "semantic",
    });
  });
});
