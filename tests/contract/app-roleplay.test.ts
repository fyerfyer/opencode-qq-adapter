import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importCard } from "../../packages/roleplay/src/persona.js";
import { App } from "../../src/app.js";
import { buildLogger } from "../../src/observability/logger.js";
import { SqliteStore } from "../../src/store/sqlite.js";
import { FakeAgent, FakeOneBot, makeTestConfig, waitFor } from "../helpers/fakes.js";

const card = fileURLToPath(
  new URL("../fixtures/roleplay/blue-fat-fish.card.json", import.meta.url),
);
const packageDir = fileURLToPath(new URL("../../packages/roleplay", import.meta.url));
const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.reverse()) await dispose();
  disposers.length = 0;
  vi.unstubAllGlobals();
  delete process.env.JEV_CONTRACT_KEY;
});

function messageEvent(id: number, text: string): Record<string, unknown> {
  return {
    time: Math.floor(Date.now() / 1000),
    self_id: 10000,
    post_type: "message",
    message_type: "private",
    sub_type: "friend",
    message_id: id,
    user_id: 20000,
    message: [{ type: "text", data: { text } }],
    raw_message: text,
    sender: { user_id: 20000, nickname: "鱼片" },
  };
}

describe("Application + roleplay plugin", () => {
  it("switches to the persona project, injects context and restores the coding project", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-rp-contract-"));
    const personas = join(root, "personas");
    const personaDir = join(personas, "blue-fat-fish");
    await mkdir(personaDir, { recursive: true });
    await importCard({ sourcePath: card, personasDir: personas, id: "blue-fat-fish" });

    const config = makeTestConfig({ projectPath: root });
    config.server.port = 0;
    config.storage.plugins_dir = join(root, "plugins");
    config.projects.roleplay = {
      path: personas,
      description: "Roleplay personas",
      agent: "qq-code",
      model: "fake/model-b",
      hidden: true,
      managed_by: "roleplay",
    };
    config.plugins = {
      roleplay: {
        enabled: true,
        path: packageDir,
        options: {
          project_id: "roleplay",
          personas_dir: personas,
          memory_exclude_recent: 0,
        },
      },
    };
    const store = new SqliteStore(":memory:");
    const agent = new FakeAgent();
    agent.agents.push({
      id: "qq-code",
      name: "QQ Code",
      description: "Core QQ agent",
      mode: "primary",
      model: "fake/model-a",
      hidden: false,
    });
    const onebot = new FakeOneBot();
    const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
    const app = new App(config, { logger, store, agent, onebot });
    await app.start();
    disposers.push(async () => {
      await app.stop();
      logger.flush?.();
    });

    onebot.emit(messageEvent(1, "!projects"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("demo")),
      10_000,
      "project list",
    );
    expect(onebot.texts().some((text) => text.includes("roleplay"))).toBe(false);

    onebot.emit(messageEvent(2, "!use roleplay"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("插件内部项目")),
      10_000,
      "hidden project rejection",
    );

    onebot.emit(messageEvent(3, "!use demo"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("已切换到项目")),
      10_000,
      "demo project",
    );

    onebot.emit(messageEvent(4, "!persona use blue-fat-fish"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("今天只吃一碗白饭")),
      10_000,
      "greeting",
    );
    expect(app.conversations.getConversation("private:20000")?.projectId).toBe("roleplay");

    onebot.emit(messageEvent(5, "我想吃白饭"));
    await waitFor(() => agent.prompts.length === 1, 10_000, "roleplay prompt");
    expect(agent.sessionInputs[0]).toMatchObject({
      directory: personaDir,
      agent: "qq-code",
    });
    expect(agent.sessionInputs[0]).not.toHaveProperty("model");
    expect(agent.prompts[0]?.text).toContain("角色扮演引擎");
    expect(agent.prompts[0]?.text).toContain("[检索上下文");
    expect(agent.prompts[0]?.text).toContain("[世界书");
    await waitFor(
      () => onebot.texts().some((text) => text.includes("fake answer")),
      10_000,
      "roleplay answer",
    );

    onebot.emit(messageEvent(6, "!memory search 白饭"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("我想吃白饭")),
      10_000,
      "memory",
    );

    onebot.emit(messageEvent(7, "!rp off"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("角色扮演已关闭")),
      10_000,
      "rp off",
    );
    expect(app.conversations.getConversation("private:20000")?.projectId).toBe("demo");
  });

  it("delivers segmented messages and degrades stickers when Jev is unavailable after a keyword trigger", async () => {
    const root = await mkdtemp(join(tmpdir(), "qq-rp-contract-"));
    const personas = join(root, "personas");
    const personaDir = join(personas, "blue-fat-fish");
    await mkdir(personaDir, { recursive: true });
    await importCard({ sourcePath: card, personasDir: personas, id: "blue-fat-fish" });

    process.env.JEV_CONTRACT_KEY = "contract-secret-key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connect ETIMEDOUT");
      }),
    );

    const config = makeTestConfig({ projectPath: root });
    config.server.port = 0;
    config.storage.plugins_dir = join(root, "plugins");
    config.projects.roleplay = {
      path: personas,
      description: "Roleplay personas",
      agent: "qq-code",
      model: "fake/model-b",
      hidden: true,
      managed_by: "roleplay",
    };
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
        keywords: ["蓝色大肥鱼"],
        cooldown_ms: 0,
        max_per_hour: null,
      },
    };
    config.plugins = {
      roleplay: {
        enabled: true,
        path: packageDir,
        options: {
          project_id: "roleplay",
          personas_dir: personas,
          memory_exclude_recent: 0,
          sticker_judge: "jev",
          jev_api_key_env: "JEV_CONTRACT_KEY",
          jev_url: "https://jev.test/v1/evaluate",
          jev_timeout_ms: 300,
        },
      },
    };
    const store = new SqliteStore(":memory:");
    const agent = new FakeAgent();
    agent.answer = "第一句。第二句。[emotion:happy]";
    agent.agents.push({
      id: "qq-code",
      name: "QQ Code",
      description: "Core QQ agent",
      mode: "primary",
      model: "fake/model-a",
      hidden: false,
    });
    const onebot = new FakeOneBot();
    const logger = buildLogger(config, { env: { NODE_ENV: "test", LOG_LEVEL: "silent" } });
    const app = new App(config, { logger, store, agent, onebot });
    await app.start();
    disposers.push(async () => {
      await app.stop();
      logger.flush?.();
    });
    await mkdir(join(root, "plugins", "roleplay", "stickers", "blue-fat-fish", "happy"), {
      recursive: true,
    });
    await writeFile(
      join(root, "plugins", "roleplay", "stickers", "blue-fat-fish", "happy", "1.gif"),
      "GIF89a",
    );

    onebot.emit(messageEvent(11, "!persona use blue-fat-fish"));
    await waitFor(
      () => onebot.texts().some((text) => text.includes("今天只吃一碗白饭")),
      10_000,
      "greeting",
    );
    const sentBeforeRun = onebot.sent.length;

    onebot.emit(messageEvent(12, "蓝色大肥鱼"));
    await waitFor(() => agent.prompts.length === 1, 10_000, "keyword prompt");
    await waitFor(
      () => app.audit.listRecent(50).some((entry) => entry.action === "run.finished"),
      10_000,
      "run finished",
    );

    const runSends = onebot.sent.slice(sentBeforeRun);
    const runTexts = runSends.flatMap((message) =>
      message.segments.flatMap((segment) => (segment.type === "text" ? [segment.text] : [])),
    );
    expect(runTexts).toEqual(["第一句。", "第二句。"]);
    expect(runTexts.join("\n")).not.toContain("[emotion:");
    expect(onebot.texts().join("\n")).not.toContain("第一句。第二句。");
    expect(
      runSends.some((message) => message.segments.some((segment) => segment.type === "image")),
    ).toBe(true);

    const audit = app.audit.listRecent(50);
    const degraded = audit.find((entry) => entry.action === "plugin.hook_degraded");
    expect(degraded?.detail).toMatchObject({
      pluginId: "roleplay",
      hook: "formatReply",
      warnings: ["sticker judge failed (network)"],
    });
    expect(degraded?.detail).toHaveProperty("runId");
    expect(audit.some((entry) => entry.action === "plugin.hook_failed")).toBe(false);
    expect(audit.some((entry) => entry.action === "run.finished")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain("contract-secret-key");
  });
});
