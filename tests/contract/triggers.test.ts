import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { App } from "../../src/app.js";
import { loadConfig } from "../../src/config/loader.js";
import { buildLogger } from "../../src/observability/logger.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { FakeAgent, FakeOneBot, makeTestConfig, waitFor } from "../helpers/fakes.js";

const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
});

function messageEvent(options: {
  id: number;
  text: string;
  userId?: number;
  groupId?: number;
  mention?: boolean;
}): Record<string, unknown> {
  const group = options.groupId !== undefined;
  const message: unknown[] = [];
  if (group && options.mention !== false) {
    message.push({ type: "at", data: { qq: "10000" } });
  }
  message.push({ type: "text", data: { text: options.text } });
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: 10000,
    post_type: "message",
    message_type: group ? "group" : "private",
    sub_type: group ? "normal" : "friend",
    message_id: options.id,
    ...(group ? { group_id: options.groupId } : {}),
    user_id: options.userId ?? 20000,
    message,
    raw_message: options.text,
    sender: { user_id: options.userId ?? 20000, nickname: "Tester" },
  };
}

async function startApp(mutate: (config: ReturnType<typeof makeTestConfig>) => void) {
  const projectPath = await mkdtemp(join(tmpdir(), "qq-trigger-contract-"));
  const config = makeTestConfig({ projectPath });
  config.server.port = 0;
  config.users["20001"] = { role: "member", projects: ["demo"], limits: {} };
  mutate(config);
  const store = new SqliteStore(":memory:");
  const agent = new FakeAgent();
  const onebot = new FakeOneBot();
  const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
  const app = new App(config, { logger, store, agent, onebot });
  await app.start();
  disposers.push(async () => {
    await app.stop();
    logger.flush?.();
  });
  return { app, store, agent, onebot };
}

describe("core triggers contract", () => {
  it("activates a group keyword without a mention and injects trigger metadata", async () => {
    const { app, agent, onebot } = await startApp((config) => {
      config.triggers = {
        group: {
          mention: true,
          reply_to_bot: true,
          keywords: ["小助手"],
          cooldown_ms: 60_000,
          max_per_hour: 20,
        },
        private: {
          mention: true,
          reply_to_bot: true,
          keywords: [],
          cooldown_ms: 0,
          max_per_hour: null,
        },
      };
    });

    onebot.emit(
      messageEvent({
        id: 1,
        groupId: 30001,
        text: "小助手 帮我看看",
        mention: false,
      }),
    );
    await waitFor(() => agent.prompts.length === 1, 3000, "keyword prompt");
    expect(agent.prompts[0]?.text).toContain('<qq_trigger type="keyword" keyword="小助手" />');
    expect(agent.prompts[0]?.text).toContain("小助手 帮我看看");

    const accepted = app.audit.listRecent(20).find((entry) => entry.action === "prompt.accepted");
    expect(accepted?.detail).toMatchObject({
      trigger: { type: "keyword", keyword: "小助手" },
    });

    // Cooldown suppresses a second trigger and records an audit event.
    onebot.emit(
      messageEvent({
        id: 2,
        groupId: 30001,
        text: "小助手 再来一次",
        mention: false,
      }),
    );
    await waitFor(
      () => app.audit.listRecent(20).some((entry) => entry.action === "trigger.limited"),
      3000,
      "trigger limited audit",
    );
    expect(agent.prompts).toHaveLength(1);
  });

  it("restricts private chats to configured keywords and lets commands bypass triggers", async () => {
    const { app, agent, onebot } = await startApp((config) => {
      config.triggers = {
        group: {
          mention: true,
          reply_to_bot: true,
          keywords: [],
          cooldown_ms: 0,
          max_per_hour: null,
        },
        private: {
          mention: true,
          reply_to_bot: false,
          keywords: ["查"],
          cooldown_ms: 0,
          max_per_hour: null,
        },
      };
    });

    onebot.emit(messageEvent({ id: 3, text: "普通聊天" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(agent.prompts).toHaveLength(0);

    onebot.emit(messageEvent({ id: 4, text: "!ping" }));
    await waitFor(() => onebot.texts().includes("pong"), 3000, "command bypass");
    expect(agent.prompts).toHaveLength(0);

    onebot.emit(messageEvent({ id: 5, text: "帮我查一下天气" }));
    await waitFor(() => agent.prompts.length === 1, 3000, "private keyword prompt");
    expect(app.store.conversations.get("private:20000")?.sessionId).toBeTruthy();
  });

  it("enforces optional group whitelist and member allow lists", async () => {
    const { app, agent, onebot } = await startApp((config) => {
      config.groups = {
        "30001": { enabled: true, allowed_users: ["*"] },
        "30002": { enabled: true, allowed_users: ["20001"] },
        "30003": { enabled: false, allowed_users: ["*"] },
      };
    });

    onebot.emit(messageEvent({ id: 6, groupId: 39999, text: "unknown group" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(agent.prompts).toHaveLength(0);
    expect(app.audit.listRecent(10).some((entry) => entry.action === "access.denied")).toBe(true);

    onebot.emit(messageEvent({ id: 7, groupId: 30002, userId: 20000, text: "not allowed" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(agent.prompts).toHaveLength(0);

    onebot.emit(messageEvent({ id: 8, groupId: 30002, userId: 20001, text: "allowed" }));
    await waitFor(() => agent.prompts.length === 1, 3000, "allowed group member prompt");

    onebot.emit(messageEvent({ id: 9, groupId: 30003, text: "disabled group" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(agent.prompts).toHaveLength(1);
  });

  it("passes trigger metadata to plugin hooks and afterRun", async () => {
    const { agent, onebot, app } = await startApp((config) => {
      config.triggers = {
        group: {
          mention: true,
          reply_to_bot: true,
          keywords: ["小助手"],
          cooldown_ms: 0,
          max_per_hour: null,
        },
        private: {
          mention: true,
          reply_to_bot: true,
          keywords: [],
          cooldown_ms: 0,
          max_per_hour: null,
        },
      };
      config.storage.plugins_dir = join(config.projects.demo?.path ?? "/tmp", "plugins");
      config.plugins = {
        "hello-fixture": {
          enabled: true,
          path: join(process.cwd(), "tests/fixtures/plugins/hello"),
          options: { greeting: "hi" },
        },
      };
    });

    onebot.emit(messageEvent({ id: 10, groupId: 30001, text: "小助手 在吗", mention: false }));
    await waitFor(() => agent.prompts.length === 1, 3000, "plugin trigger prompt");
    await waitFor(
      () => agent.prompts[0]?.text.includes("[fixture-context:demo]") === true,
      3000,
      "hook context",
    );
    const lastRunPath = join(app.config.storage.plugins_dir, "hello-fixture", "last-run.json");
    await waitFor(
      () =>
        agent.prompts.length === 1 &&
        app.audit.listRecent(30).some((entry) => entry.action === "run.finished") &&
        true,
      3000,
      "run finished",
    );
    const deadline = Date.now() + 3000;
    let raw: string | null = null;
    while (Date.now() < deadline) {
      try {
        const text = await readFile(lastRunPath, "utf8");
        if (text.includes("keyword")) {
          raw = text;
          break;
        }
      } catch {
        // plugin afterRun may still be writing
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw ?? "{}")).toMatchObject({
      trigger: { type: "keyword", keyword: "小助手" },
    });
  });

  it("hot-reloads trigger rules saved through the admin API", async () => {
    const projectPath = await mkdtemp(join(tmpdir(), "qq-trigger-admin-"));
    const configPath = join(projectPath, "config.yaml");
    const config = makeTestConfig({ projectPath });
    config.server.port = 0;
    await writeFile(configPath, stringifyYaml(config), "utf8");
    const loaded = await loadConfig(configPath, { checkPaths: true });
    const store = new SqliteStore(":memory:");
    const agent = new FakeAgent();
    const onebot = new FakeOneBot();
    const logger = buildLogger(loaded.config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
    const app = new App(loaded.config, {
      logger,
      store,
      agent,
      onebot,
      configPath,
      adminPassword: "test-admin-password",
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
      body: JSON.stringify({ password: "test-admin-password" }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    const { csrfToken } = (await login.json()) as { csrfToken: string };
    const headers: Record<string, string> = {
      cookie,
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
    };

    const initial = await fetch(`${baseUrl}/admin/api/triggers`, { headers: { cookie } });
    expect(initial.status).toBe(200);
    const { hash } = (await initial.json()) as { hash: string };

    const saved = await fetch(`${baseUrl}/admin/api/triggers`, {
      method: "PUT",
      headers: { ...headers, "x-config-hash": hash },
      body: JSON.stringify({
        triggers: {
          group: {
            mention: true,
            reply_to_bot: true,
            keywords: [],
            cooldown_ms: 0,
            max_per_hour: null,
          },
          private: {
            mention: true,
            reply_to_bot: false,
            keywords: ["查"],
            cooldown_ms: 0,
            max_per_hour: null,
          },
        },
      }),
    });
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as { hash: string; reload: { ok: boolean } };
    expect(savedBody.reload.ok).toBe(true);

    onebot.emit(messageEvent({ id: 20, text: "普通聊天" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(agent.prompts).toHaveLength(0);

    onebot.emit(messageEvent({ id: 21, text: "帮我查一下天气" }));
    await waitFor(() => agent.prompts.length === 1, 3000, "private keyword prompt");
    expect(agent.prompts[0]?.text).toContain('<qq_trigger type="keyword" keyword="查" />');

    const updated = await fetch(`${baseUrl}/admin/api/triggers`, {
      method: "PUT",
      headers: { ...headers, "x-config-hash": savedBody.hash },
      body: JSON.stringify({
        triggers: {
          group: {
            mention: true,
            reply_to_bot: true,
            keywords: [],
            cooldown_ms: 0,
            max_per_hour: null,
          },
          private: {
            mention: true,
            reply_to_bot: false,
            keywords: [],
            cooldown_ms: 0,
            max_per_hour: null,
          },
        },
      }),
    });
    expect(updated.status).toBe(200);

    onebot.emit(messageEvent({ id: 22, text: "普通聊天" }));
    await waitFor(() => agent.prompts.length === 2, 3000, "private default prompt");
    expect(agent.prompts[1]?.text).toContain("普通聊天");
  });
});
