import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { App } from "../../src/app.js";
import { loadConfig } from "../../src/config/loader.js";
import { buildLogger } from "../../src/observability/logger.js";
import { TraceTrail } from "../../src/observability/trace.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { FakeAgent, FakeOneBot, makeIncomingMessage, waitFor } from "../helpers/fakes.js";

const ADMIN_PASSWORD = "test-admin-password";
const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
});

interface AdminHarness {
  app: App;
  baseUrl: string;
  root: string;
  configPath: string;
  projectPath: string;
  promptRoot: string;
  openCodeConfigDir: string;
  agent: FakeAgent;
  cookie: string;
  csrf: string;
}

interface StartAdminAppOptions {
  napcatDataDir?: string;
  onebot?: {
    connected?: boolean;
    loginOk?: boolean | null;
    online?: boolean | null;
    selfId?: number | null;
  };
}

async function startAdminApp(options: StartAdminAppOptions = {}): Promise<AdminHarness> {
  const root = await mkdtemp(join(tmpdir(), "qq-admin-"));
  const projectPath = join(root, "project");
  const promptRoot = join(root, "prompts");
  const openCodeConfigDir = join(root, "opencode");
  const configPath = join(root, "config.yaml");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(projectPath, { recursive: true }));
  await writeFile(
    configPath,
    stringify({
      version: 3,
      server: { port: 0 },
      onebot: { url: "ws://127.0.0.1:3001", access_token: "test" },
      ...(options.napcatDataDir !== undefined
        ? {
            napcat: {
              data_dir: options.napcatDataDir,
              webui_url: "http://127.0.0.1:6099",
            },
          }
        : {}),
      opencode: {
        config_dir: openCodeConfigDir,
        service: { mode: "off", base_url: "http://127.0.0.1:1" },
      },
      storage: {
        database_path: join(root, "bridge.db"),
        inbox_dir: join(root, "inbox"),
      },
      security: { rate_limit: { runs_per_hour: 30 } },
      default_project: "demo",
      users: {
        "20000": { role: "owner", projects: ["*"] },
      },
      projects: {
        demo: {
          path: projectPath,
        },
      },
      plugins: {
        "hello-fixture": {
          path: join(process.cwd(), "tests/fixtures/plugins/hello"),
          options: { secretKey: "TEST_PLUGIN_KEY" },
        },
      },
      admin: { enabled: true },
    }),
    "utf8",
  );

  const loaded = await loadConfig(configPath, { checkPaths: true });
  const config = loaded.config;
  config.server.port = 0;
  const store = new SqliteStore(":memory:");
  const onebot = new FakeOneBot();
  if (options.onebot?.connected !== undefined) onebot.connected = options.onebot.connected;
  if (options.onebot?.loginOk !== undefined) onebot.loginOk = options.onebot.loginOk;
  if (options.onebot?.online !== undefined) onebot.online = options.onebot.online;
  if (options.onebot?.selfId !== undefined) onebot.selfId = options.onebot.selfId;
  const agent = new FakeAgent();
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const app = new App(config, {
    logger,
    store,
    agent,
    onebot,
    configPath,
    adminPassword: ADMIN_PASSWORD,
    promptRoot,
  });
  await app.start();
  disposers.push(async () => {
    await app.stop();
    logger.flush?.();
  });

  const baseUrl = `http://127.0.0.1:${app.httpPort}`;
  const login = await fetch(`${baseUrl}/admin/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  const body = (await login.json()) as { csrfToken: string };
  return {
    app,
    baseUrl,
    root,
    configPath,
    projectPath,
    promptRoot,
    openCodeConfigDir,
    agent,
    cookie,
    csrf: body.csrfToken,
  };
}

async function request(
  harness: AdminHarness,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    csrf?: string | null;
    configHash?: string;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    cookie: harness.cookie,
    accept: "application/json",
  };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const csrf = options.csrf === undefined ? harness.csrf : options.csrf;
  if (csrf !== null && options.method !== undefined && options.method !== "GET") {
    headers["x-csrf-token"] = csrf;
  }
  if (options.configHash !== undefined) headers["x-config-hash"] = options.configHash;
  return fetch(`${harness.baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function access(harness: AdminHarness): Promise<{
  configHash: string;
  users: Array<{
    qq: string;
    note?: string;
    hourlyLimit: number | null;
    hourlyUsage: number;
  }>;
  projects: Array<{ id: string; hidden: boolean }>;
  defaults: { hourlyLimit: number | null };
}> {
  const response = await request(harness, "/admin/api/access");
  expect(response.status).toBe(200);
  return (await response.json()) as never;
}

describe("Admin HTTP API", () => {
  it("requires a session, protects writes with CSRF, and logs out", async () => {
    const harness = await startAdminApp();
    const unauthenticated = await fetch(`${harness.baseUrl}/admin/api/auth/session`);
    expect(unauthenticated.status).toBe(401);

    const session = await request(harness, "/admin/api/auth/session");
    expect(session.status).toBe(200);
    const sessionBody = (await session.json()) as { authenticated: boolean; csrfToken: string };
    expect(sessionBody.authenticated).toBe(true);
    expect(sessionBody.csrfToken).toBe(harness.csrf);

    const csrfRejected = await request(harness, "/admin/api/conversations/private%3A20000/unbind", {
      method: "POST",
      csrf: null,
    });
    expect(csrfRejected.status).toBe(403);

    const logout = await request(harness, "/admin/api/auth/logout", { method: "POST" });
    expect(logout.status).toBe(200);
    const after = await request(harness, "/admin/api/overview");
    expect(after.status).toBe(401);
  });

  it("rejects bad passwords and rate limits repeated failures", async () => {
    const harness = await startAdminApp();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await fetch(`${harness.baseUrl}/admin/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "wrong-password" }),
      });
      expect(response.status).toBe(401);
    }
    const limited = await fetch(`${harness.baseUrl}/admin/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    expect(limited.status).toBe(429);
  });

  it("changes the admin password and revokes other sessions", async () => {
    const harness = await startAdminApp();
    const secondLogin = await fetch(`${harness.baseUrl}/admin/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    expect(secondLogin.status).toBe(200);
    const secondCookie = secondLogin.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");

    const change = await request(harness, "/admin/api/auth/password", {
      method: "POST",
      body: {
        currentPassword: ADMIN_PASSWORD,
        newPassword: "new-admin-password",
      },
    });
    expect(change.status).toBe(200);
    const changeBody = (await change.json()) as { csrfToken: string };
    expect(changeBody.csrfToken).not.toBe(harness.csrf);

    const secondSession = await fetch(`${harness.baseUrl}/admin/api/auth/session`, {
      headers: { cookie: secondCookie },
    });
    expect(secondSession.status).toBe(401);

    const oldPassword = await fetch(`${harness.baseUrl}/admin/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    expect(oldPassword.status).toBe(401);

    const newPassword = await fetch(`${harness.baseUrl}/admin/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "new-admin-password" }),
    });
    expect(newPassword.status).toBe(200);
  });

  it("edits users with optimistic config hashes and refuses invalid YAML", async () => {
    const harness = await startAdminApp();
    const snapshot = await access(harness);
    expect(snapshot.users.some((user) => user.qq === "20000")).toBe(true);
    expect(snapshot.projects.some((project) => project.id === "demo")).toBe(true);
    expect(snapshot.projects.some((project) => project.id === "@chat")).toBe(false);

    const update = await request(harness, "/admin/api/users/20000", {
      method: "PUT",
      configHash: snapshot.configHash,
      body: { role: "owner", projects: ["*"], note: "edited from webui" },
    });
    expect(update.status).toBe(200);
    const updateBody = (await update.json()) as { hash: string; applied: string[] };
    expect(updateBody.applied).toContain("users");
    const source = await readFile(harness.configPath, "utf8");
    expect(source).toContain("edited from webui");

    const stale = await request(harness, "/admin/api/users/20001", {
      method: "PUT",
      configHash: snapshot.configHash,
      body: { role: "member", projects: ["*"] },
    });
    expect(stale.status).toBe(409);

    const before = await readFile(harness.configPath, "utf8");
    const invalid = await request(harness, "/admin/api/config", {
      method: "PUT",
      body: {
        content: "version: 3\nusers:\n  not-a-qq:\n    role: owner\n",
        expectedHash: updateBody.hash,
      },
    });
    expect(invalid.status).toBe(400);
    expect(await readFile(harness.configPath, "utf8")).toBe(before);

    const comment = await request(harness, "/admin/api/config", {
      method: "PUT",
      body: {
        content: `${before}\n# edited from admin API\n`,
        expectedHash: updateBody.hash,
      },
    });
    expect(comment.status).toBe(200);
    expect(await readFile(harness.configPath, "utf8")).toContain("edited from admin API");
  });

  it("stores and exposes a user-level unlimited hourly quota", async () => {
    const harness = await startAdminApp();
    let snapshot = await access(harness);
    expect(snapshot.defaults.hourlyLimit).toBe(30);

    const update = await request(harness, "/admin/api/users/20000", {
      method: "PUT",
      configHash: snapshot.configHash,
      body: {
        role: "owner",
        projects: ["*"],
        limits: { runs_per_hour: null },
      },
    });
    expect(update.status).toBe(200);

    const source = await readFile(harness.configPath, "utf8");
    expect(source).toContain("runs_per_hour: null");

    snapshot = await access(harness);
    const user = snapshot.users.find((item) => item.qq === "20000");
    expect(user).toMatchObject({ hourlyLimit: null, hourlyUsage: 0 });
  });

  it("surfaces config read failures instead of returning an access snapshot", async () => {
    const harness = await startAdminApp();
    await rm(harness.configPath);
    const response = await request(harness, "/admin/api/access");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "config_unreadable" });
  });

  it("edits users and internal projects without sending path keys in the body", async () => {
    const harness = await startAdminApp();
    let snapshot = await access(harness);

    const user = await request(harness, "/admin/api/users/20001", {
      method: "PUT",
      configHash: snapshot.configHash,
      body: {
        role: "member",
        projects: ["demo"],
      },
    });
    expect(user.status).toBe(200);
    const hash = ((await user.json()) as { hash: string }).hash;
    snapshot = await access(harness);
    expect(snapshot.users.some((item) => item.qq === "20001")).toBe(true);

    const project = await request(harness, "/admin/api/projects/other", {
      method: "PUT",
      configHash: hash,
      body: {
        path: harness.projectPath,
        hidden: true,
      },
    });
    expect(project.status).toBe(200);
    snapshot = await access(harness);
    expect(snapshot.projects.find((item) => item.id === "other")?.hidden).toBe(true);
    expect(snapshot.projects.some((item) => item.id === "other")).toBe(true);
  });

  it("lists live OpenCode agents for projects and validates project agent selection", async () => {
    const harness = await startAdminApp();
    harness.agent.agents.push({
      id: "review",
      name: "Review",
      description: "Review agent",
      mode: "primary",
      model: "fake/model-b",
      hidden: false,
    });
    harness.agent.agents.push({
      id: "helper",
      name: "Helper",
      description: "Hidden subagent",
      mode: "subagent",
      model: null,
      hidden: false,
    });

    const list = await request(harness, "/admin/api/agents?projectId=demo");
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as {
      agents: Array<{ id: string; mode: string; hidden: boolean }>;
    };
    expect(listBody.agents.map((agent) => agent.id)).toContain("build");
    expect(listBody.agents.map((agent) => agent.id)).toContain("review");

    const missingProject = await request(harness, "/admin/api/agents?projectId=nope");
    expect(missingProject.status).toBe(404);
    expect(await missingProject.json()).toMatchObject({ error: "project_not_found" });

    const snapshot = await access(harness);
    const invalid = await request(harness, "/admin/api/projects/other", {
      method: "PUT",
      configHash: snapshot.configHash,
      body: {
        path: harness.projectPath,
        agent: "helper",
      },
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_agent" });

    const invalidId = await request(harness, "/admin/api/projects/other", {
      method: "PUT",
      configHash: snapshot.configHash,
      body: {
        path: harness.projectPath,
        agent: "does-not-exist",
      },
    });
    expect(invalidId.status).toBe(400);
    expect(await invalidId.json()).toMatchObject({ error: "invalid_agent" });

    const valid = await request(harness, "/admin/api/projects/other", {
      method: "PUT",
      configHash: snapshot.configHash,
      body: {
        path: harness.projectPath,
        agent: "review",
      },
    });
    expect(valid.status).toBe(200);
    const source = await readFile(harness.configPath, "utf8");
    expect(source).toContain("agent: review");
    expect(source).not.toContain("model:");

    const updated = await access(harness);
    const inherited = await request(harness, "/admin/api/projects/other", {
      method: "PUT",
      configHash: updated.configHash,
      body: {
        path: harness.projectPath,
        agent: null,
      },
    });
    expect(inherited.status).toBe(200);
    const latest = await access(harness);

    const originalListAgents = harness.agent.listAgents.bind(harness.agent);
    harness.agent.listAgents = async () => {
      throw new Error("opencode down");
    };
    const unavailable = await request(harness, "/admin/api/agents?projectId=demo");
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ error: "opencode_unavailable" });

    const unavailableSave = await request(harness, "/admin/api/projects/other", {
      method: "PUT",
      configHash: latest.configHash,
      body: {
        path: harness.projectPath,
        agent: "review",
      },
    });
    expect(unavailableSave.status).toBe(503);
    expect(await unavailableSave.json()).toMatchObject({ error: "opencode_unavailable" });

    const inheritWhileUnavailable = await request(harness, "/admin/api/projects/other", {
      method: "PUT",
      configHash: latest.configHash,
      body: {
        path: harness.projectPath,
        agent: null,
      },
    });
    expect(inheritWhileUnavailable.status).toBe(200);
    harness.agent.listAgents = originalListAgents;
  });

  it("manages prompt files and backups without path traversal", async () => {
    const harness = await startAdminApp();
    const created = await request(harness, "/admin/api/prompts/qq-code.md", {
      method: "PUT",
      body: { content: "# prompt v1\n" },
    });
    expect(created.status).toBe(200);

    const updated = await request(harness, "/admin/api/prompts/qq-code.md", {
      method: "PUT",
      body: { content: "# prompt v2\n" },
    });
    expect(updated.status).toBe(200);

    const backups = await request(harness, "/admin/api/prompts/qq-code.md/backups");
    expect(backups.status).toBe(200);
    const backupBody = (await backups.json()) as { backups: Array<{ name: string }> };
    expect(backupBody.backups.length).toBeGreaterThan(0);
    const backup = backupBody.backups[0]?.name ?? "";

    const restore = await request(harness, "/admin/api/prompts/qq-code.md/restore", {
      method: "POST",
      body: { backup },
    });
    expect(restore.status).toBe(200);
    const restored = (await restore.json()) as { content: string };
    expect(restored.content).toBe("# prompt v1\n");

    const traversal = await request(harness, "/admin/api/prompts/..%2Fevil.md", {
      method: "PUT",
      body: { content: "nope" },
    });
    expect(traversal.status).toBe(400);

    const invalid = await request(harness, "/admin/api/prompts/evil.txt", {
      method: "PUT",
      body: { content: "nope" },
    });
    expect(invalid.status).toBe(400);
  });

  it("deletes agent files with backup, reload, audit and plugin-managed protection", async () => {
    const harness = await startAdminApp();
    expect(harness.openCodeConfigDir).toBe(join(harness.root, "opencode"));
    await mkdir(harness.promptRoot, { recursive: true });
    await writeFile(join(harness.promptRoot, "mine.md"), "v1\n", "utf8");
    await writeFile(
      join(harness.promptRoot, "qq-rp.md"),
      "---\n# managed by @opencode-qq/roleplay; version: 0.4.0\n---\n\nRP\n",
      "utf8",
    );

    const meta = await request(harness, "/admin/api/meta");
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ openCodeConfigDir: harness.openCodeConfigDir });

    const prompts = await request(harness, "/admin/api/prompts");
    expect(await prompts.json()).toMatchObject({ configDir: harness.openCodeConfigDir });

    const reloadsBefore = harness.agent.reloads;
    const deleted = await request(harness, "/admin/api/prompts/mine.md", { method: "DELETE" });
    expect(deleted.status).toBe(200);
    const body = (await deleted.json()) as {
      name: string;
      backup: string | null;
      reload: { ok: boolean };
    };
    expect(body.name).toBe("mine.md");
    expect(body.backup).not.toBeNull();
    expect(await readFile(body.backup ?? "", "utf8")).toBe("v1\n");
    expect(body.reload.ok).toBe(true);
    expect(harness.agent.reloads).toBe(reloadsBefore + 1);
    await expect(readFile(join(harness.promptRoot, "mine.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    const protectedDelete = await request(harness, "/admin/api/prompts/qq-rp.md", {
      method: "DELETE",
    });
    expect(protectedDelete.status).toBe(409);
    expect(await protectedDelete.json()).toMatchObject({ error: "prompt_managed" });

    const badOverride = await request(harness, "/admin/api/prompts/qq-rp.md?override=yes", {
      method: "DELETE",
    });
    expect(badOverride.status).toBe(400);

    const forcedDelete = await request(harness, "/admin/api/prompts/qq-rp.md?override=true", {
      method: "DELETE",
    });
    expect(forcedDelete.status).toBe(200);

    const missing = await request(harness, "/admin/api/prompts/missing.md", { method: "DELETE" });
    expect(missing.status).toBe(404);

    const audit = await request(harness, "/admin/api/audit?limit=50");
    const auditBody = (await audit.json()) as { entries: Array<{ action: string }> };
    expect(auditBody.entries.map((entry) => entry.action)).toContain("admin.prompt.deleted");
  });

  it("writes a plugin-referenced secret and reloads that plugin", async () => {
    const harness = await startAdminApp();
    const response = await request(harness, "/admin/api/plugins/hello-fixture/secrets", {
      method: "PUT",
      body: { key: "TEST_PLUGIN_KEY", value: "plugin-secret-value" },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      key: string;
      configured: boolean;
      reload: { ok: boolean } | null;
    };
    expect(body).toMatchObject({
      key: "TEST_PLUGIN_KEY",
      configured: true,
      reload: { ok: true },
    });
    expect(await readFile(join(dirname(harness.configPath), ".env"), "utf8")).toContain(
      "TEST_PLUGIN_KEY=plugin-secret-value",
    );
    expect(JSON.stringify(body)).not.toContain("plugin-secret-value");

    const rejected = await request(harness, "/admin/api/plugins/hello-fixture/secrets", {
      method: "PUT",
      body: { key: "UNRELATED_KEY", value: "nope" },
    });
    expect(rejected.status).toBe(400);
  });

  it("reloads OpenCode configuration from the admin API", async () => {
    const harness = await startAdminApp();
    const response = await request(harness, "/admin/api/opencode/reload", { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(harness.agent.reloads).toBe(1);
  });

  it("defers an OpenCode reload until the active run finishes", async () => {
    const harness = await startAdminApp();
    harness.agent.autoComplete = false;
    await harness.app.conversations.submit(makeIncomingMessage({ text: "hold the run" }), "demo");
    await waitFor(
      () => harness.app.conversations.status("private:20000").activeRun?.sessionId !== null,
      3000,
      "active run",
    );

    const response = await request(harness, "/admin/api/opencode/reload", { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      deferred: true,
      activeRuns: 1,
      queuedRuns: 0,
    });
    expect(harness.agent.reloads).toBe(0);

    const sessionId = harness.app.conversations.status("private:20000").activeRun?.sessionId ?? "";
    harness.agent.complete(sessionId);
    await waitFor(() => harness.agent.reloads === 1, 3000, "deferred reload");
  });

  it("updates an agent model and hot-reloads OpenCode", async () => {
    const harness = await startAdminApp();
    await mkdir(harness.promptRoot, { recursive: true });
    await writeFile(
      join(harness.promptRoot, "my-agent.md"),
      "---\ndescription: Mine\n---\n\nBody\n",
      "utf8",
    );

    const response = await request(harness, "/admin/api/prompts/my-agent.md/model", {
      method: "PUT",
      body: { model: "fake/model-b" },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      prompt: { model: string | null; content: string };
      reload: { ok: boolean };
    };
    expect(body.prompt.model).toBe("fake/model-b");
    expect(body.reload.ok).toBe(true);
    expect(harness.agent.reloads).toBe(1);
    expect(await readFile(join(harness.promptRoot, "my-agent.md"), "utf8")).toContain(
      "model: fake/model-b",
    );
  });

  it("reloads OpenCode after saving agent prompt content", async () => {
    const harness = await startAdminApp();
    await mkdir(harness.promptRoot, { recursive: true });
    await writeFile(join(harness.promptRoot, "my-agent.md"), "Body\n", "utf8");

    const response = await request(harness, "/admin/api/prompts/my-agent.md", {
      method: "PUT",
      body: { content: "---\n---\n\nChanged\n" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reload: { ok: true } });
    expect(harness.agent.reloads).toBe(1);
  });

  it("refuses to save an agent model while a run is active", async () => {
    const harness = await startAdminApp();
    await mkdir(harness.promptRoot, { recursive: true });
    await writeFile(
      join(harness.promptRoot, "my-agent.md"),
      "---\ndescription: Mine\n---\n\nBody\n",
      "utf8",
    );
    harness.agent.autoComplete = false;
    await harness.app.conversations.submit(makeIncomingMessage({ text: "hold" }), "demo");
    await waitFor(
      () => harness.app.conversations.status("private:20000").activeRun?.sessionId !== null,
      3000,
      "active run",
    );

    const response = await request(harness, "/admin/api/prompts/my-agent.md/model", {
      method: "PUT",
      body: { model: "fake/model-b" },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "agent_config_busy" });
    expect(harness.agent.reloads).toBe(0);
    expect(await readFile(join(harness.promptRoot, "my-agent.md"), "utf8")).not.toContain(
      "model: fake/model-b",
    );

    const sessionId = harness.app.conversations.status("private:20000").activeRun?.sessionId ?? "";
    harness.agent.complete(sessionId);
    await waitFor(
      () => harness.app.conversations.status("private:20000").activeRun === null,
      3000,
      "run completion",
    );

    const retry = await request(harness, "/admin/api/prompts/my-agent.md/model", {
      method: "PUT",
      body: { model: "fake/model-b" },
    });
    expect(retry.status).toBe(200);
    expect(harness.agent.reloads).toBe(1);
  });

  it("refuses to save agent prompt content while a run is active", async () => {
    const harness = await startAdminApp();
    await mkdir(harness.promptRoot, { recursive: true });
    await writeFile(join(harness.promptRoot, "my-agent.md"), "Body\n", "utf8");
    harness.agent.autoComplete = false;
    await harness.app.conversations.submit(makeIncomingMessage({ text: "hold" }), "demo");
    await waitFor(
      () => harness.app.conversations.status("private:20000").activeRun?.sessionId !== null,
      3000,
      "active run",
    );

    const response = await request(harness, "/admin/api/prompts/my-agent.md", {
      method: "PUT",
      body: { content: "---\n---\n\nChanged\n" },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "agent_config_busy" });
    expect(await readFile(join(harness.promptRoot, "my-agent.md"), "utf8")).toBe("Body\n");

    const sessionId = harness.app.conversations.status("private:20000").activeRun?.sessionId ?? "";
    harness.agent.complete(sessionId);
  });

  it("applies an agent model change to existing live sessions", async () => {
    const harness = await startAdminApp();
    await mkdir(harness.promptRoot, { recursive: true });
    await writeFile(
      join(harness.promptRoot, "my-agent.md"),
      "---\ndescription: Mine\n---\n\nBody\n",
      "utf8",
    );
    harness.app.config.opencode.default_agent = "my-agent";
    await harness.app.conversations.submit(makeIncomingMessage({ text: "hold" }), "demo");
    await waitFor(
      () => harness.app.conversations.status("private:20000").activeRun === null,
      3000,
      "run completion",
    );
    const sessionId = harness.app.conversations.getConversation("private:20000")?.sessionId;

    const response = await request(harness, "/admin/api/prompts/my-agent.md/model", {
      method: "PUT",
      body: { model: "fake/model-b" },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      reload: { appliedSessions?: number; failedSessions?: number };
    };
    expect(body.reload).toMatchObject({ appliedSessions: 1, failedSessions: 0 });
    expect(harness.agent.switchedModels).toEqual([{ sessionId, model: "fake/model-b" }]);
  });

  it("applies a model edited through the raw prompt editor to live sessions", async () => {
    const harness = await startAdminApp();
    await mkdir(harness.promptRoot, { recursive: true });
    await writeFile(
      join(harness.promptRoot, "my-agent.md"),
      "---\ndescription: Mine\n---\n\nBody\n",
      "utf8",
    );
    harness.app.config.opencode.default_agent = "my-agent";
    await harness.app.conversations.submit(makeIncomingMessage({ text: "hold" }), "demo");
    await waitFor(
      () => harness.app.conversations.status("private:20000").activeRun === null,
      3000,
      "run completion",
    );
    const sessionId = harness.app.conversations.getConversation("private:20000")?.sessionId;

    const response = await request(harness, "/admin/api/prompts/my-agent.md", {
      method: "PUT",
      body: { content: "---\nmodel: fake/model-b\n---\n\nBody\n" },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      reload: { appliedSessions?: number; failedSessions?: number };
    };
    expect(body.reload).toMatchObject({ appliedSessions: 1, failedSessions: 0 });
    expect(harness.agent.switchedModels).toEqual([{ sessionId, model: "fake/model-b" }]);
  });

  it("marks plugin-managed agents read-only until advanced override", async () => {
    const harness = await startAdminApp();
    await mkdir(harness.promptRoot, { recursive: true });
    await writeFile(
      join(harness.promptRoot, "qq-rp.md"),
      "---\n# managed by @opencode-qq/roleplay; version: 0.4.0\ndescription: RP\n---\n\nRP prompt\n",
      "utf8",
    );

    const list = await request(harness, "/admin/api/prompts");
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      prompts: Array<{ name: string; owner: string; managedBy: string | null; editable: boolean }>;
    };
    expect(body.prompts.find((item) => item.name === "qq-rp.md")).toMatchObject({
      owner: "plugin",
      managedBy: "@opencode-qq/roleplay",
      editable: false,
    });

    const rejected = await request(harness, "/admin/api/prompts/qq-rp.md", {
      method: "PUT",
      body: { content: "changed" },
    });
    expect(rejected.status).toBe(409);

    const overridden = await request(harness, "/admin/api/prompts/qq-rp.md", {
      method: "PUT",
      body: { content: "changed", override: true },
    });
    expect(overridden.status).toBe(200);
    expect(((await overridden.json()) as { content: string }).content).toBe("changed");
  });

  it("lists available models for the agents page", async () => {
    const harness = await startAdminApp();
    const models = await request(harness, "/admin/api/models?projectId=demo");
    expect(models.status).toBe(200);
    const modelBody = (await models.json()) as {
      models: Array<{ id: string; capabilities: { input: string[] } }>;
    };
    expect(modelBody.models[0]).toMatchObject({
      id: "fake/model-a",
      capabilities: { input: ["text", "image"] },
    });
  });

  it("returns dashboard data", async () => {
    const harness = await startAdminApp();
    const overview = await request(harness, "/admin/api/overview");
    expect(overview.status).toBe(200);
    const body = (await overview.json()) as {
      status: { status: string };
      config: { projects: number };
    };
    expect(body.config.projects).toBe(1);
    expect(["ok", "degraded"]).toContain(body.status.status);
  });

  it("filters and paginates audit entries on the server", async () => {
    const harness = await startAdminApp();
    const ts = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();
    harness.app.audit.record({
      ts,
      actorQq: 20000,
      chatKey: null,
      projectId: null,
      action: "test.alpha",
      detail: { n: 1 },
    });
    harness.app.audit.record({
      ts: ts + 1000,
      actorQq: 20000,
      chatKey: null,
      projectId: null,
      action: "test.alpha",
      detail: { n: 2 },
    });
    harness.app.audit.record({
      ts: ts + 2000,
      actorQq: 20001,
      chatKey: null,
      projectId: null,
      action: "test.beta",
      detail: { n: 3 },
    });
    harness.app.audit.record({
      ts: new Date(2026, 0, 6, 12, 0, 0, 0).getTime(),
      actorQq: 20000,
      chatKey: null,
      projectId: null,
      action: "test.alpha",
      detail: { n: 4 },
    });

    const page = await request(
      harness,
      "/admin/api/audit?limit=1&offset=0&actorQq=20000&action=test.alpha&from=2026-01-05&to=2026-01-05",
    );
    expect(page.status).toBe(200);
    const body = (await page.json()) as {
      entries: Array<{ action: string; detail: { n: number } }>;
      total: number;
      hasMore: boolean;
      actions: string[];
    };
    expect(body.total).toBe(2);
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]?.detail).toEqual({ n: 2 });
    expect(body.hasMore).toBe(true);
    expect(body.actions).toEqual(expect.arrayContaining(["test.alpha", "test.beta"]));

    const second = await request(
      harness,
      "/admin/api/audit?limit=1&offset=1&actorQq=20000&action=test.alpha&from=2026-01-05&to=2026-01-05",
    );
    const secondBody = (await second.json()) as {
      entries: Array<{ detail: { n: number } }>;
      hasMore: boolean;
    };
    expect(secondBody.entries[0]?.detail).toEqual({ n: 1 });
    expect(secondBody.hasMore).toBe(false);

    const invalid = await request(harness, "/admin/api/audit?from=2026-02-30");
    expect(invalid.status).toBe(400);
  });

  it("aggregates usage by date range with filters and day compatibility", async () => {
    const harness = await startAdminApp();
    harness.app.store.usage.recordPrompt("2026-01-05", 20000, "demo");
    harness.app.store.usage.addRunUsage("2026-01-05", 20000, "demo", {
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.5,
    });
    harness.app.store.usage.recordPrompt("2026-01-06", 20001, "demo");
    harness.app.store.usage.recordPrompt("2026-01-06", 20000, "other");

    const range = await request(harness, "/admin/api/usage?from=2026-01-05&to=2026-01-06");
    expect(range.status).toBe(200);
    const body = (await range.json()) as {
      from: string;
      to: string;
      rows: Array<{ day: string; actorQq: number; projectId: string; prompts: number }>;
      days: Array<{ day: string; prompts: number }>;
      total: { prompts: number; inputTokens: number; outputTokens: number; costUsd: number };
      actors: number[];
      projects: string[];
    };
    expect(body.from).toBe("2026-01-05");
    expect(body.to).toBe("2026-01-06");
    expect(body.total).toMatchObject({
      prompts: 3,
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.5,
    });
    expect(body.days).toEqual([
      expect.objectContaining({ day: "2026-01-05", prompts: 1 }),
      expect.objectContaining({ day: "2026-01-06", prompts: 2 }),
    ]);
    expect(body.actors).toEqual([20000, 20001]);
    expect(body.projects).toEqual(["demo", "other"]);

    const filtered = await request(
      harness,
      "/admin/api/usage?from=2026-01-05&to=2026-01-06&actorQq=20000&projectId=demo",
    );
    const filteredBody = (await filtered.json()) as typeof body;
    expect(filteredBody.rows).toHaveLength(1);
    expect(filteredBody.total.prompts).toBe(1);

    const compat = await request(harness, "/admin/api/usage?day=2026-01-05");
    const compatBody = (await compat.json()) as typeof body & { day?: string };
    expect(compatBody.day).toBe("2026-01-05");
    expect(compatBody.total.prompts).toBe(1);

    const invalid = await request(harness, "/admin/api/usage?from=2026-01-07&to=2026-01-06");
    expect(invalid.status).toBe(400);
  });

  it("manages OpenCode MCP servers and skills with hash checks and hot reload", async () => {
    const harness = await startAdminApp();
    const initial = await request(harness, "/admin/api/opencode/resources");
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as {
      configDir: string;
      configFile: string;
      hash: string;
      servers: Record<string, Record<string, unknown>>;
      skills: { managedDir: string; sources: string[]; installed: Array<{ id: string }> };
    };
    expect(initialBody.configDir).toBe(harness.openCodeConfigDir);
    expect(initialBody.servers).toEqual({});
    expect(initialBody.skills.installed).toEqual([]);

    const reloadsBefore = harness.agent.reloads;
    const saved = await request(harness, "/admin/api/opencode/mcp/local-a", {
      method: "PUT",
      body: {
        config: {
          type: "local",
          command: ["npx", "-y", "example-mcp"],
          environment: { API_TOKEN: "{env:MCP_TOKEN}" },
        },
        expectedHash: initialBody.hash,
      },
    });
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as {
      resources: typeof initialBody;
      backup: string | null;
      reload: { ok: boolean };
    };
    expect(savedBody.resources.servers["local-a"]).toMatchObject({ type: "local" });
    expect(savedBody.reload.ok).toBe(true);
    expect(harness.agent.reloads).toBe(reloadsBefore + 1);

    const conflict = await request(harness, "/admin/api/opencode/mcp/remote-a", {
      method: "PUT",
      body: {
        config: { type: "remote", url: "https://mcp.example.com/mcp" },
        expectedHash: initialBody.hash,
      },
    });
    expect(conflict.status).toBe(409);

    const imported = await request(harness, "/admin/api/opencode/mcp/import", {
      method: "POST",
      body: {
        servers: {
          "remote-a": { type: "remote", url: "https://mcp.example.com/mcp" },
        },
        expectedHash: savedBody.resources.hash,
      },
    });
    expect(imported.status).toBe(200);
    const importedBody = (await imported.json()) as { resources: typeof initialBody };
    expect(Object.keys(importedBody.resources.servers).sort()).toEqual(["local-a", "remote-a"]);

    const removed = await request(harness, "/admin/api/opencode/mcp/local-a", {
      method: "DELETE",
      configHash: importedBody.resources.hash,
    });
    expect(removed.status).toBe(200);
    const removedBody = (await removed.json()) as { resources: typeof initialBody };
    expect(removedBody.resources.servers["local-a"]).toBeUndefined();

    const skillContent = [
      "---",
      "name: Demo Skill",
      "description: Demo description",
      "---",
      "",
      "Do the demo.",
      "",
    ].join("\n");
    const created = await request(harness, "/admin/api/opencode/skills", {
      method: "POST",
      body: { id: "demo-skill", content: skillContent },
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { resources: typeof initialBody };
    expect(createdBody.resources.skills.installed[0]).toMatchObject({
      id: "demo-skill",
      enabled: true,
    });

    const toggled = await request(harness, "/admin/api/opencode/skills/demo-skill/enabled", {
      method: "PUT",
      body: { enabled: false },
    });
    expect(toggled.status).toBe(200);
    const toggledBody = (await toggled.json()) as {
      resources: { skills: { installed: Array<{ enabled: boolean }> } };
    };
    expect(toggledBody.resources.skills.installed[0]?.enabled).toBe(false);

    const sources = await request(harness, "/admin/api/opencode/skills/sources", {
      method: "PUT",
      body: {
        sources: ["./team-skills", "https://example.com/skills/"],
        expectedHash: createdBody.resources.hash,
      },
    });
    expect(sources.status).toBe(200);
    const sourcesBody = (await sources.json()) as { resources: typeof initialBody };
    expect(sourcesBody.resources.skills.sources).toEqual([
      "./team-skills",
      "https://example.com/skills/",
    ]);

    const deletedSkill = await request(harness, "/admin/api/opencode/skills/demo-skill", {
      method: "DELETE",
    });
    expect(deletedSkill.status).toBe(200);

    const audit = await request(harness, "/admin/api/audit?limit=50");
    const auditBody = (await audit.json()) as {
      entries: Array<{ action: string }>;
    };
    const actions = auditBody.entries.map((entry) => entry.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "admin.opencode.mcp.saved",
        "admin.opencode.mcp.imported",
        "admin.opencode.skill.created",
      ]),
    );
  });

  it("reads trigger defaults and updates triggers with hashes, comments and audit", async () => {
    const harness = await startAdminApp();
    const withComment = `${await readFile(harness.configPath, "utf8")}\n# trigger comment stays\n`;
    await writeFile(harness.configPath, withComment, "utf8");

    const initial = await request(harness, "/admin/api/triggers");
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as {
      triggers: {
        group: {
          mention: boolean;
          reply_to_bot: boolean;
          keywords: string[];
          cooldown_ms: number;
          max_per_hour: number | null;
        };
        private: {
          mention: boolean;
          reply_to_bot: boolean;
          keywords: string[];
          cooldown_ms: number;
          max_per_hour: number | null;
        };
      };
      hash: string;
      path: string;
      warnings: string[];
    };
    const defaults = {
      mention: true,
      reply_to_bot: true,
      keywords: [],
      cooldown_ms: 0,
      max_per_hour: null,
    };
    expect(initialBody.triggers).toEqual({ group: defaults, private: defaults });
    expect(initialBody.path).toBe(harness.configPath);
    expect(initialBody.hash).toBe(createHash("sha256").update(withComment).digest("hex"));
    expect(Array.isArray(initialBody.warnings)).toBe(true);

    const update = await request(harness, "/admin/api/triggers", {
      method: "PUT",
      configHash: initialBody.hash,
      body: {
        triggers: {
          group: {
            mention: false,
            reply_to_bot: true,
            keywords: [" 小助手 ", "小助手", "新词"],
            cooldown_ms: 1500,
            max_per_hour: 5,
          },
          private: { keywords: [] },
        },
      },
    });
    expect(update.status).toBe(200);
    const updateBody = (await update.json()) as typeof initialBody & {
      backup: string | null;
      applied: string[];
      restartRequired: string[];
      reload: { ok: boolean };
    };
    expect(updateBody.triggers.group).toEqual({
      mention: false,
      reply_to_bot: true,
      keywords: ["小助手", "新词"],
      cooldown_ms: 1500,
      max_per_hour: 5,
    });
    expect(updateBody.triggers.private).toEqual(defaults);
    expect(updateBody.hash).not.toBe(initialBody.hash);
    expect(updateBody.path).toBe(harness.configPath);
    expect(updateBody.backup).toEqual(expect.any(String));
    expect(updateBody.applied).toContain("triggers");
    expect(updateBody.restartRequired).toEqual([]);
    expect(updateBody.reload.ok).toBe(true);
    const source = await readFile(harness.configPath, "utf8");
    expect(source).toContain("# trigger comment stays");
    expect(source).toContain("小助手");
    expect(source).toContain("cooldown_ms: 1500");
    expect(source).toContain("max_per_hour: 5");

    const second = await request(harness, "/admin/api/triggers", {
      method: "PUT",
      configHash: updateBody.hash,
      body: {
        triggers: {
          group: { ...updateBody.triggers.group, mention: true, keywords: ["小助手"] },
          private: {
            ...updateBody.triggers.private,
            reply_to_bot: false,
            cooldown_ms: 250,
            max_per_hour: null,
          },
        },
      },
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as typeof updateBody;
    expect(secondBody.triggers.group.keywords).toEqual(["小助手"]);
    expect(secondBody.triggers.group.mention).toBe(true);
    expect(secondBody.triggers.private.reply_to_bot).toBe(false);
    expect(secondBody.triggers.private.cooldown_ms).toBe(250);
    expect(secondBody.triggers.private.max_per_hour).toBeNull();

    const fetched = await request(harness, "/admin/api/triggers");
    expect(fetched.status).toBe(200);
    const fetchedBody = (await fetched.json()) as typeof initialBody;
    expect(fetchedBody.triggers).toEqual(secondBody.triggers);
    expect(fetchedBody.hash).toBe(secondBody.hash);

    const audit = await request(harness, "/admin/api/audit?action=admin.triggers.updated&limit=10");
    expect(audit.status).toBe(200);
    const auditBody = (await audit.json()) as {
      entries: Array<{ detail: Record<string, unknown> }>;
    };
    expect(auditBody.entries.length).toBeGreaterThanOrEqual(2);
    expect(auditBody.entries[0]?.detail).toMatchObject({
      group: { mention: true, keywords: 1 },
      private: { reply_to_bot: false, keywords: 0 },
    });
    expect(JSON.stringify(auditBody.entries[0]?.detail)).not.toContain("小助手");
  });

  it("rejects invalid trigger updates and stale configuration hashes", async () => {
    const harness = await startAdminApp();
    const initial = await request(harness, "/admin/api/triggers");
    expect(initial.status).toBe(200);
    const { hash } = (await initial.json()) as { hash: string };
    const before = await readFile(harness.configPath, "utf8");

    const stale = await request(harness, "/admin/api/triggers", {
      method: "PUT",
      configHash: "stale-hash",
      body: { triggers: { group: { keywords: ["ok"] }, private: {} } },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "config_conflict" });
    expect(await readFile(harness.configPath, "utf8")).toBe(before);

    const blank = await request(harness, "/admin/api/triggers", {
      method: "PUT",
      configHash: hash,
      body: { triggers: { group: { keywords: ["   "] }, private: {} } },
    });
    expect(blank.status).toBe(400);
    expect(await blank.json()).toMatchObject({ error: "invalid_request" });
    expect(await readFile(harness.configPath, "utf8")).toBe(before);

    const unknown = await request(harness, "/admin/api/triggers", {
      method: "PUT",
      configHash: hash,
      body: {
        triggers: { group: { mention: true, unexpected: true }, private: {} },
      },
    });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: "invalid_request" });
    expect(await readFile(harness.configPath, "utf8")).toBe(before);
  });

  it("requires auth for NapCat login APIs and returns unconfigured by default", async () => {
    const harness = await startAdminApp();
    const unauthLogin = await fetch(`${harness.baseUrl}/admin/api/napcat/login`);
    expect(unauthLogin.status).toBe(401);
    const unauthQrcode = await fetch(`${harness.baseUrl}/admin/api/napcat/qrcode`);
    expect(unauthQrcode.status).toBe(401);

    const login = await request(harness, "/admin/api/napcat/login");
    expect(login.status).toBe(200);
    const snapshot = (await login.json()) as Record<string, unknown>;
    expect(snapshot).toMatchObject({
      configured: false,
      configuredReason: "data_dir_not_configured",
      webuiUrl: null,
      tokenAvailable: false,
      online: true,
      qrcodeAvailable: false,
      qrcodeVersion: null,
      qrcodeUpdatedAt: null,
    });
    expect(snapshot).not.toHaveProperty("token");
    const qrcode = await request(harness, "/admin/api/napcat/qrcode");
    expect(qrcode.status).toBe(404);
    expect(await qrcode.json()).toMatchObject({ error: "qrcode_unavailable" });
  });

  it("serves NapCat login status and the no-store QR image", async () => {
    const napcatDir = await mkdtemp(join(tmpdir(), "qq-admin-napcat-"));
    disposers.push(async () => rm(napcatDir, { recursive: true, force: true }));
    const token = "tok en+/=&中文";
    await mkdir(join(napcatDir, "config"), { recursive: true });
    await mkdir(join(napcatDir, "cache"), { recursive: true });
    await writeFile(join(napcatDir, "config", "webui.json"), JSON.stringify({ token }), "utf8");
    const qrcodeBytes = await readFile(join(process.cwd(), "tests/fixtures/red.png"));
    await writeFile(join(napcatDir, "cache", "qrcode.png"), qrcodeBytes);
    const harness = await startAdminApp({
      napcatDataDir: napcatDir,
      onebot: { connected: true, loginOk: false, online: false, selfId: 123456 },
    });

    const login = await request(harness, "/admin/api/napcat/login");
    expect(login.status).toBe(200);
    const snapshot = (await login.json()) as {
      configured: boolean;
      configuredReason: string | null;
      webuiUrl: string | null;
      tokenAvailable: boolean;
      loginOk: boolean | null;
      online: boolean | null;
      connected: boolean;
      selfId: number | null;
      qrcodeAvailable: boolean;
      qrcodeVersion: string | null;
      qrcodeUpdatedAt: number | null;
    };
    expect(snapshot).toMatchObject({
      configured: true,
      configuredReason: null,
      tokenAvailable: true,
      webuiUrl: `http://127.0.0.1:6099/webui?token=${encodeURIComponent(token)}`,
      loginOk: false,
      online: false,
      connected: true,
      selfId: 123456,
      qrcodeAvailable: true,
    });
    expect(snapshot.qrcodeVersion).not.toBeNull();
    expect(typeof snapshot.qrcodeUpdatedAt).toBe("number");
    expect(snapshot).not.toHaveProperty("token");

    const qrcode = await request(harness, "/admin/api/napcat/qrcode");
    expect(qrcode.status).toBe(200);
    expect(qrcode.headers.get("content-type")).toContain("image/png");
    expect(qrcode.headers.get("cache-control")).toContain("no-store");
    expect(Buffer.from(await qrcode.arrayBuffer()).equals(qrcodeBytes)).toBe(true);

    const audit = await request(harness, "/admin/api/audit?limit=100");
    expect(audit.status).toBe(200);
    expect(await audit.text()).not.toContain(token);

    await rm(join(napcatDir, "cache", "qrcode.png"));
    const missing = await request(harness, "/admin/api/napcat/qrcode");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "qrcode_unavailable" });
    const afterDelete = (await (await request(harness, "/admin/api/napcat/login")).json()) as {
      qrcodeAvailable: boolean;
    };
    expect(afterDelete.qrcodeAvailable).toBe(false);
  });

  it("serves the WebUI static root and reports 503 JSON when it is not built", async () => {
    const previousDist = process.env.OPENCODE_QQ_WEBUI_DIST;
    const webuiRoot = await mkdtemp(join(tmpdir(), "qq-webui-http-"));
    disposers.push(async () => {
      if (previousDist === undefined) delete process.env.OPENCODE_QQ_WEBUI_DIST;
      else process.env.OPENCODE_QQ_WEBUI_DIST = previousDist;
      await rm(webuiRoot, { recursive: true, force: true });
    });
    process.env.OPENCODE_QQ_WEBUI_DIST = webuiRoot;
    const harness = await startAdminApp();

    for (const path of ["/admin", "/admin/", "/admin/settings"]) {
      const response = await fetch(`${harness.baseUrl}${path}`);
      expect(response.status).toBe(503);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toEqual({
        error: "webui_not_built",
        message: "Admin WebUI 尚未构建，请先运行 pnpm build:webui 或 pnpm build。",
      });
    }

    const indexHtml = "<!doctype html><title>webui fixture</title>";
    await mkdir(join(webuiRoot, "assets"), { recursive: true });
    await writeFile(join(webuiRoot, "index.html"), indexHtml, "utf8");
    await writeFile(join(webuiRoot, "assets", "app.js"), "console.log('webui');", "utf8");
    await writeFile(
      join(webuiRoot, "favicon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      "utf8",
    );

    const index = await fetch(`${harness.baseUrl}/admin`);
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(index.headers.get("cache-control")).toBe("no-store");
    expect(await index.text()).toBe(indexHtml);

    const spa = await fetch(`${harness.baseUrl}/admin/settings`);
    expect(spa.status).toBe(200);
    expect(spa.headers.get("cache-control")).toBe("no-store");
    expect(await spa.text()).toBe(indexHtml);

    const asset = await fetch(`${harness.baseUrl}/admin/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await asset.text()).toBe("console.log('webui');");

    const favicon = await fetch(`${harness.baseUrl}/admin/favicon.svg`);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("content-type")).toContain("image/svg+xml");
    expect(await favicon.text()).toContain("<svg");

    const missingAsset = await fetch(`${harness.baseUrl}/admin/assets/missing.js`);
    expect(missingAsset.status).toBe(404);
    expect(await missingAsset.json()).toEqual({ error: "asset_not_found" });

    const redirect = await fetch(`${harness.baseUrl}/favicon.ico`, { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/admin/favicon.svg");
  });

  it("lists, filters and returns agent run traces with validation and auth", async () => {
    const harness = await startAdminApp();
    const store = harness.app.store;
    const startedRun1 = new Date(2026, 0, 5, 12, 0, 0).getTime();
    const startedRun2 = new Date(2026, 0, 6, 9, 0, 0).getTime();
    store.runs.create({
      id: "run_trace_1",
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: "ses_trace_1",
      actorQq: 20000,
      status: "completed",
      startedAt: startedRun1,
      finishedAt: startedRun1 + 2_000,
      stopReason: null,
      error: null,
      usageJson: JSON.stringify({
        cost: 0.01,
        tokens: { input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    });
    store.traces.createSpan({
      id: "trace_1_root",
      runId: "run_trace_1",
      parentId: null,
      name: "run",
      kind: "run",
      status: "ok",
      startedAt: startedRun1,
      endedAt: startedRun1 + 2_000,
      durationMs: 2_000,
      attributes: {
        contentStored: false,
        trigger: { type: "mention" },
        agent: "qq-code",
        model: "fake/model-a",
        usage: {
          cost: 0.01,
          tokens: { input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
      seq: 1,
    });
    store.traces.createSpan({
      id: "trace_1_tool",
      runId: "run_trace_1",
      parentId: "trace_1_root",
      name: "tool.read",
      kind: "tool",
      status: "ok",
      startedAt: startedRun1 + 200,
      endedAt: startedRun1 + 500,
      durationMs: 300,
      attributes: { contentStored: false, toolName: "read", callId: "call_1" },
      seq: 2,
    });
    store.runs.create({
      id: "run_trace_2",
      chatKey: "private:20001",
      projectId: "other",
      sessionId: null,
      actorQq: 20001,
      status: "failed",
      startedAt: startedRun2,
      finishedAt: startedRun2 + 500,
      stopReason: null,
      error: "provider.transport: ECONNREFUSED",
      usageJson: null,
    });
    store.traces.createSpan({
      id: "trace_2_root",
      runId: "run_trace_2",
      parentId: null,
      name: "run",
      kind: "run",
      status: "error",
      startedAt: startedRun2,
      endedAt: startedRun2 + 500,
      durationMs: 500,
      attributes: { contentStored: false, error: "provider.transport: ECONNREFUSED" },
      seq: 1,
    });
    store.runs.create({
      id: "run_untraced_contract",
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: null,
      actorQq: 20000,
      status: "completed",
      startedAt: startedRun1,
      finishedAt: startedRun1 + 100,
      stopReason: null,
      error: null,
      usageJson: null,
    });

    const unauthorized = await fetch(`${harness.baseUrl}/admin/api/traces`);
    expect(unauthorized.status).toBe(401);

    const firstPage = await request(harness, "/admin/api/traces?limit=1");
    expect(firstPage.status).toBe(200);
    const firstBody = (await firstPage.json()) as {
      entries: Array<Record<string, unknown>>;
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
      projects: string[];
    };
    expect(firstBody.total).toBe(2);
    expect(firstBody.limit).toBe(1);
    expect(firstBody.offset).toBe(0);
    expect(firstBody.hasMore).toBe(true);
    expect(firstBody.projects).toEqual(["demo", "other"]);
    expect(firstBody.entries).toHaveLength(1);
    expect(firstBody.entries[0]).toMatchObject({
      runId: "run_trace_2",
      projectId: "other",
      status: "failed",
      durationMs: 500,
      error: "provider.transport: ECONNREFUSED",
      spanCount: 1,
      toolCount: 0,
      contentStored: false,
    });

    const secondPage = await request(harness, "/admin/api/traces?limit=1&offset=1");
    const secondBody = (await secondPage.json()) as typeof firstBody;
    expect(secondBody.hasMore).toBe(false);
    expect(secondBody.entries[0]).toMatchObject({
      runId: "run_trace_1",
      chatKey: "private:20000",
      projectId: "demo",
      actorQq: 20000,
      status: "completed",
      startedAt: startedRun1,
      durationMs: 2_000,
      agent: "qq-code",
      model: "fake/model-a",
      trigger: { type: "mention" },
      usage: {
        cost: 0.01,
        tokens: { input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
      spanCount: 2,
      toolCount: 1,
      contentStored: false,
    });

    for (const query of [
      "status=completed",
      "projectId=demo",
      "actorQq=20000",
      "from=2026-01-05&to=2026-01-05",
    ]) {
      const filtered = await request(harness, `/admin/api/traces?${query}`);
      expect(filtered.status).toBe(200);
      const body = (await filtered.json()) as typeof firstBody;
      expect(body.total).toBe(1);
      expect(body.entries[0]).toMatchObject({ runId: "run_trace_1" });
    }
    const failedOnly = await request(harness, "/admin/api/traces?status=failed&actorQq=20001");
    expect(failedOnly.status).toBe(200);
    const failedBody = (await failedOnly.json()) as typeof firstBody;
    expect(failedBody.entries.map((entry) => entry.runId)).toEqual(["run_trace_2"]);

    for (const [query, code] of [
      ["limit=0", "invalid_limit"],
      ["limit=201", "invalid_limit"],
      ["offset=-1", "invalid_offset"],
      ["status=not-a-status", "invalid_request"],
      ["projectId=bad%20id", "invalid_request"],
      ["actorQq=123", "invalid_qq"],
      ["from=2026-02-30", "invalid_from"],
      ["from=2026-01-06&to=2026-01-05", "invalid_range"],
    ] as const) {
      const invalid = await request(harness, `/admin/api/traces?${query}`);
      expect(invalid.status).toBe(400);
      const errorBody = (await invalid.json()) as { error: string };
      expect(errorBody.error).toBe(code);
    }

    const detail = await request(harness, "/admin/api/traces/run_trace_1");
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      run: { id: string; status: string };
      summary: { runId: string; spanCount: number; toolCount: number };
      spans: Array<{ id: string; parentId: string | null; name: string }>;
    };
    expect(detailBody.run).toMatchObject({ id: "run_trace_1", status: "completed" });
    expect(detailBody.summary).toMatchObject({
      runId: "run_trace_1",
      spanCount: 2,
      toolCount: 1,
    });
    expect(detailBody.spans.map((span) => span.id)).toEqual(["trace_1_root", "trace_1_tool"]);
    expect(detailBody.spans[1]).toMatchObject({ parentId: "trace_1_root", name: "tool.read" });

    for (const runId of ["run_untraced_contract", "run_missing_contract"]) {
      const missing = await request(harness, `/admin/api/traces/${runId}`);
      expect(missing.status).toBe(404);
      const missingBody = (await missing.json()) as { error: string; message: string };
      expect(missingBody.error).toBe("trace_not_found");
      expect(missingBody.message).toContain("运行追踪不存在");
    }
    const invalidId = await request(harness, "/admin/api/traces/bad%20id");
    expect(invalidId.status).toBe(400);

    const secretStartedAt = new Date(2026, 0, 7, 12, 0, 0).getTime();
    store.runs.create({
      id: "run_trace_secret",
      chatKey: "private:20000",
      projectId: "demo",
      sessionId: "ses_secret",
      actorQq: 20000,
      status: "running",
      startedAt: secretStartedAt,
      finishedAt: null,
      stopReason: null,
      error: null,
      usageJson: null,
    });
    const trail = new TraceTrail({
      config: harness.app.config,
      store,
      logger: harness.app.logger,
    });
    trail.prepareSubmission("run_trace_secret", {
      trigger: null,
      queued: false,
      inputChars: 17,
      inputImages: 0,
      promptChars: 17,
      userText: "API_SECRET_PROMPT",
      promptText: "API_SECRET_PROMPT",
    });
    trail.startRun({
      record: {
        id: "run_trace_secret",
        chatKey: "private:20000",
        projectId: "demo",
        sessionId: "ses_secret",
        actorQq: 20000,
        status: "running",
        startedAt: secretStartedAt,
        finishedAt: null,
        stopReason: null,
        error: null,
        usageJson: null,
      },
      message: { text: "API_SECRET_PROMPT", images: [] },
      profile: null,
      replyText: null,
    });
    trail.finishRun({
      runId: "run_trace_secret",
      status: "completed",
      finishedAt: secretStartedAt + 500,
      metadata: { agent: "qq-code", model: "fake/model-a" },
      replyText: "API_SECRET_REPLY",
    });
    store.runs.finish("run_trace_secret", {
      status: "completed",
      finishedAt: secretStartedAt + 500,
    });
    const secretDetail = await request(harness, "/admin/api/traces/run_trace_secret");
    expect(secretDetail.status).toBe(200);
    const secretText = await secretDetail.text();
    expect(secretText).not.toContain("API_SECRET_PROMPT");
    expect(secretText).not.toContain("API_SECRET_REPLY");
    const secretBody = JSON.parse(secretText) as {
      summary: { contentStored: boolean };
      spans: Array<{ attributes: Record<string, unknown> }>;
    };
    expect(secretBody.summary.contentStored).toBe(false);
    expect(secretBody.spans.every((span) => span.attributes.contentStored === false)).toBe(true);
  });
});
